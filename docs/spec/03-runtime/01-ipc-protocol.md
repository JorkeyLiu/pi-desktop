# 01. IPC Protocol

## 1. Goal

Define a stable contract between the renderer and main.

Principles:

1. All capabilities go through the preload allowlist
2. Requests/responses are typed
3. Long-running tasks use event streams, not a single oversized response
4. Errors must have a code + message

## 2. API Groups

| Domain | Description |
|---|---|
| `app` | App info, health checks |
| `agent` | Conversation, queued-send stop/abort, status, and interactive asktool resolution |
| `plan` | Plan proposal listing, resolution, and change events |
| `session` | Session CRUD / history / title metadata and summarization |
| `session collaboration` | Read-only bounded collaboration status for sidebar projections; mutation stays in the reviewed plugin gateway |
| `settings` | Config read/write |
| `secrets` | Secret write/delete/exists (never return plaintext to UI logs) |
| `project` | Workspace selection, logical project groups, and query |
| `tool` | Permission confirmation callback |
| `shell` | Host shell catalog and persisted default shell |
| `log` | Diagnostics that the frontend can display |
| `plugin` | Plugin install/enable-disable/query/permissions |
| `commandPalette` | Command palette search and execution |
| `workspace` | Workspace selection and legacy working-tree diagnostics |
| `browser` | Work panel embedded preview navigation/bounds/visibility + state events |
| `fs` | Work panel workspace file listing/reading/reveal, chat file-reference completion against the project, session scratch, and attachment roots, plus user-initiated open with the OS default handler (read-only) |
| `window` | Frameless window state, controls, and compatibility work-panel geometry channels |
| `menu` | Allowlisted application-menu commands and native editing/window actions |
| `notification` | Durable inbox list/read/clear, new/activated events, and native-notification sound cues |
| `stats` | Completed-turn token history (host RPC; dashboard is plugin-owned) |
| `voice/live` | App-owned real-time calls, secret-free status/settings DTOs, and per-call media ports |

## 3. Channel Conventions

```text
invoke: pi-desktop/<domain>/<action>
event: pi-desktop/<domain>/event/<name>
```

Examples:

- `pi-desktop/agent/prompt`
- `pi-desktop/agent/steer`
- `pi-desktop/agent/stop`
- `pi-desktop/agent/abort`
- `pi-desktop/agent/event/message`
- `pi-desktop/agent/askTool/resolve`
- `pi-desktop/session/list`
- `pi-desktop/project/open`
- `pi-desktop/project/pickFolders`
- `pi-desktop/project/clone`
- `pi-desktop/project/cloneCheckout`
- `pi-desktop/project/openFolder`
- `pi-desktop/project-group/list`
- `pi-desktop/project-group/create`
- `pi-desktop/project-group/rename`
- `pi-desktop/project-group/update`
- `pi-desktop/project-group/memory/get` / `save`
- `pi-desktop/project-group/instructions/get` / `save`
- `pi-desktop/session/getScratchPath`
- `pi-desktop/session/openScratchPath`
- `pi-desktop/session/collaboration`
- `pi-desktop/session/get-handoff-summary`

## 3.1 Logical project groups

A project group is the ChatGPT-style project container used by the renderer.
The host owns its id, display name, ordered roots, primary root, shared memory,
and shared instructions. The first selected root is primary.

```ts
type ProjectGroupRoot = { path: string; name: string; position: number };
type ProjectGroupRecord = {
  id: string;
  name: string;
  primaryPath: string;
  roots: ProjectGroupRoot[];
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  lastOpenedAt: number;
  legacy?: boolean;
};
```

`project-group/create` is additive and does not change the active workspace.
`project-group/list` returns one row per logical group; old path projects are
returned as `legacy` single-root groups. Group memory and instructions are
shared by all sessions whose primary path belongs to the group. The first
selected root is primary at creation; `project-group/update` may promote any
other selected root by naming it as `primary`, and the host then stores that
root first. The primary path is the default builtin-tool workspace. The runtime
advertises all registered roots; an absolute path under an additional root is
canonicalized and executed against that root, while arbitrary external paths
still require the ordinary permission flow.
roots; an absolute path under an additional root is canonicalized and executed
against that root, while arbitrary external paths still require the ordinary
permission flow.

## 4. Common Response Envelope

```ts
type Result<T> =
 | { ok: true; data: T }
 | { ok: false; error: AppError };

type AppError = {
 code: string;
 message: string;
 details?: unknown;
 retriable?: boolean;
};
```

## 5. Agent API

### 5.1 prompt

```ts
type AgentPromptRequest = {
 sessionId: string;
 content: string;
 /** Host-owned collaboration delivery; its ledger supplies content and provenance. */
 sessionMessageId?: string;
 attachments?: AgentPromptAttachment[];
 /** Truncate durable transcript to N leading messages before append (regenerate). */
 truncateBefore?: number;
 /** Renderer snapshot used to close the prompt-to-completion notification race. */
 viewingSessionId?: string | null;
};

type AgentPromptAttachment = {
 path: string;
 name: string;
 kind: "image" | "file";
 mimeType?: string;
 size?: number;
 /** `@path` text this attachment occupies inline in `content`; main-filled. */
 inlinePath?: string;
};

type AgentPromptResponse = {
 accepted: boolean;
 turnId: string;
};
```

Slash template expansion (D123): when `content` starts with `/name` and the
name matches a loaded pi prompt template, the main-process handler expands
the invocation (`parseCommandArgs` + `substituteArgs`) before persisting.
The persisted user message stores `content = expanded text` plus an optional
`command: string` field carrying the typed invocation for transcript
display. Explicit Skill invocations also persist validated `skillMentions`
with UTF-16 offsets into `command`, allowing the transcript to show each
Skill separately from the user's remaining text after reopening a session.
These optional transcript metadata fields do not alter the model-facing
`content`. Reseed replays `content`, so the agent context is identical across
restarts. Builtin/plugin slash aliases never reach this channel — the
renderer executes them locally. Unknown `/foo` passes through as literal
content. Ordinary `@path` tokens are not transformed anywhere in the pipeline
(D124). Composer-owned pasted file references travel separately in
`attachments`; they are validated and prepared by Electron main at dispatch,
so a pasted image does not depend on the model being able to interpret a path
token.

Prompt execution resolves `mode`, `providerId`, `modelId`, and `thinkingLevel`
from the durable session record and snapshots the effective command shell ID and
dialect for Bash.
The renderer changes those values through
`pi-desktop/session/configure` while the session is idle:

```ts
type ThinkingLevel =
  | "off" | "minimal" | "low" | "medium"
  | "high" | "xhigh" | "max";
type SessionThinkingLevel = ThinkingLevel | "omit";

type SessionConfigureRequest = {
  id: string;
  mode: "plan" | "goal" | "agent";
  providerId?: string;
  modelId?: string;
  modelSelectionSource?: "user" | "agent" | "default" | null;
  thinkingLevel: SessionThinkingLevel;
};
```

`session/configure` is accepted only while the session is idle.
`modelSelectionSource` rides beside `providerId`/`modelId` and is persisted
on the session record at the same level: only an explicit Composer choice
writes `"user"`; absent, `null`, or an unknown value is automatic
resolution and never counts as `"user"`. The same field name carries the
origin in a steer request's `modelSelection` object. Mode, provider,
model, permission, and shell-default changes are rejected while a turn or a
Plan/Goal `pending`/`queued`/`running` record exists. The renderer may keep these
controls editable during a turn, but it queues the latest full configuration
locally and invokes this channel only after the terminal event; the running
turn never observes that optimistic next-turn choice.

Only a changed effective global `defaultCommandShell` is idle-only across all
affected sessions: any active turn or pending/queued/running Plan/Goal work blocks
that shell change, while an omitted or idempotent shell field does not.

`attachments` is an additive prompt field. The renderer sends metadata and a
source path only; it never sends binary data. Electron main validates the path
against the session scratch/project roots and persists image bytes in the
content-addressed attachment store. An explicit image within the 10 MB
per-image bound becomes a transient pi-ai image block regardless of the
published model record or the binding's `supportsImages` value; an over-size or
unreadable explicit image fails the send with `PAYLOAD_TOO_LARGE` /
`UNSUPPORTED` instead of becoming a path. `supportsImages` remains accepted as
informational metadata (D664 / ADR 0334). Restored history also has a 30 MB aggregate raw
image-byte budget: the sidecar considers persisted attachments newest-first and
preserves every eligible image when the total fits. If the budget is exceeded,
older images use the existing safe `@path` fallback. Unknown/custom models
without an explicit image override, non-vision models, oversized images, and
unavailable refs also use the safe fallback. Main uses streamed hashing and file
copying for oversized images. The durable user message stores `content` plus
attachment metadata/ref, never base64. An image the draft named inline also
carries that `@path` text as `inlinePath` on the durable message and on the
sidecar attachment: the runtime keeps the prompt content blocks in the user's
order instead of appending every image after the text, and the transcript
renders the image at that position. A message resent from its durable row —
Edit, a regenerated variant, or an assistant retry — sends that recorded
`inlinePath` next to the stored `attachments/<sha256>` ref, so the position
survives the resend while the ref keeps identifying the bytes; re-deriving the
position from the ref would leave the image with no place in the prompt. An
attachment without it keeps the trailing position, and an edited prompt that
no longer names the text loses its placement rather than gaining a second one.
Invalid attachment paths fail with `PATH_OUTSIDE_WORKSPACE`.

Regenerate history (D109) also uses session channels:

- `pi-desktop/session/saveRevision`
- `pi-desktop/session/listRevisions`
- `pi-desktop/session/activateRevision`

Root user turns may include `revisionRootId`, `revisionCount`, and
`activeRevision`. Activating a revision replaces the live tail with
`prefix + archived branch` and disposes the session agent.
The sidecar receives only the prepared attachment subset needed for the current
turn. On a vision runtime, persisted refs are hydrated from session-bound
attachment/scratch/project roots. The current prompt row is excluded by message
id before hydration, so it does not consume the history budget; oversized,
over-budget, or unavailable images remain safe path fallbacks. This keeps
renderer, main, sidecar, the models.dev catalog, and host persistence on one
capability-aware contract.

### 5.1a Steer an active turn

`pi-desktop/agent/steer` accepts `AgentSteerRequest`:

```ts
type AgentSteerRequest = {
 sessionId: string;
 expectedTurnId: string;
 content: string;
 messageId?: string;
 attachments?: AgentPromptAttachment[];
 /**
  * Renderer-observed model selection at send time. Main resolves a changed
  * selection to a full provider binding and delivers it with the steer, so
  * the running turn's next provider request uses it. Absent or unchanged
  * keeps the running binding; it never creates Host queue rows.
  */
 modelSelection?: {
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
 };
};
```

It returns `{ accepted: true, turnId }` for the existing turn. Main checks its
active durable turn, asks the existing sidecar runtime for the active project's
attachment roots and model image capability, then applies the ordinary bounded
attachment preparation. The sidecar revalidates `expectedTurnId` after that IO.
A missing, ended, stopping, or mismatched turn, or a pending plan/goal approval,
fails with `TURN_NOT_FOUND`; it never falls back to starting or queueing a turn.
An empty payload fails with `INVALID_ARGUMENT`.

The internal `agent.steeringContext` and `agent.steer` methods use only an
existing runtime. They do not run `runtimeFor` or `session.beginTurn`.
Steering cannot change permission mode, workspace, or approved execution.
When the request carries a changed `modelSelection`, main resolves it through
the normal launch path (refreshing vendor-auth bindings as a launch does) and
attaches the resulting `provider` binding and `thinkingLevel` to the
sidecar `agent.steer` call; the running turn adopts them at its next
provider-request boundary. Resolution failure refuses this steer with
`MODEL_NOT_CONFIGURED` before the sidecar takes the message: nothing is
injected into the running turn, the renderer shows the reason and keeps
the draft, and no queue row is created. Slash text is literal input on this
channel.

Accepted input is echoed as ordinary user message events with the current
`turnId`, main-prepared attachment refs, and `UiMessage.steering: true`. This
persisted marker protects accepted input from Smart Stop after renderer reload.
A native Pi `message_end` may additionally carry the optional additive
`replacesMessageId`: the provisional streaming row id whose durable SDK entry
this event publishes. The renderer re-keys exactly that row (active, cache,
retained) and a generic event without the field leaves every other
row untouched. The field adds no event kind, RACP kind, or storage change.
A user `message_end` can additionally
carry `precedingAssistant`, a streaming snapshot that reserves the reply's
position before the input is persisted. Main writes both through its replayable
outbox; the host replaces only that provisional assistant row with its terminal
snapshot, preserving its id, sequence and owning turn. No image bytes enter the
durable message. This is an additive desktop channel and event field; it does
not change RACP, the host RPC version, or the storage schema. See ADR active-turn-steering.

### 5.2 stop at the next turn boundary

```ts
type AgentStopRequest = {
 sessionId: string;
 turnId?: string;
};

type AgentStopResponse = {
 requested: boolean;
};
```

`pi-desktop/agent/stop` requests a graceful stop for the active runtime. The
sidecar evaluates the one-shot request after the current assistant response and
completed tool batch, at the same boundary where it would otherwise start the
next model request. The current durable turn then emits `agent_end` and is
finalized as `completed`; the request does not abort the provider stream,
cancel running tools, or open a second concurrent turn. An idle session returns
`requested: false`.

The Host owns the persisted prompt queue. **Send now** uses queue promotion and
steering into the active turn; it does not call this graceful-stop channel.

### 5.2b Per-child control is model-owned, with one emergency stop

```ts
type AgentStopSubagentsRequest = {
 sessionId: string;
 delegationIds: string[]; // exactly one id
};

type AgentStopSubagentsResponse = {
 pending: string[];
};
```

User-direct subagent input (ADR 0353) rides two additional channels with the
same local/native/remote gates as stop. `agentSteerSubagent`
(`AgentSteerSubagentRequest {sessionId, delegationId, content, messageId,
expectedTurnId?, attachments?: AgentPromptAttachment[]}` →
`{accepted: true, delegationId, turnId?}`) queues text — with the shared
Composer's optional image attachments — into a still-running delegation at
any chain depth; `agentContinueSubagent` (same request shape, attachments
included) continues a settled chain through the spawn/seed lifecycle
without awakening an ended parent, preserving the target's logical parent
context and permission scope. Both dedupe by `messageId`,
fail closed on stale session/turn or a parallel live chain, and sidecar
methods are `agent.steerSubagent` / `agent.continueSubagent`. Agent mode,
locally persisted sessions only: `native-pi:` and `remote:` sessions are
refused before dispatch.

`pi-desktop/agent/stop-subagents` stops exactly one running subagent: the
emergency stop handle shown on that child's task card, in its transcript-tab
footer (the former composer stop slot, chain-latest id), and on its dock
row. It is no longer the sole user-direct child control kind (steer/continue
above are the text-input kinds), and there is no stop-all
form: an omitted, empty, or multi-id list
is rejected in main and in the sidecar, native-Pi sessions are rejected
before dispatch, and remote sessions are refused both by the renderer's
local-only guard and by main itself, which requires a locally persisted
session in its own host before dispatch: `native-pi:` ids are rejected by
prefix, `remote:` ids are refused by prefix, and a session from another host
has no local row to resolve, so unknown ids fail closed. The runtime kernel behind it (`stopSubagents`, shared with
`TaskStop`) stops only records that are still running. Model-owned child
control stays inside the agent runtime: `Task` starts it,
`TaskSteer` queues a follow-up into a running one, `Task(resume)` continues a
settled chain, and `TaskStop` cancels it.

Parent-level control stays on this surface: `agent/stop` (graceful stop at the
next turn boundary) and `agent/abort` (abort the turn, which cascades to the
children it started).

### 5.3 abort

```ts
type AgentAbortRequest = {
 sessionId: string;
 turnId?: string;
};
```

The abort request and response carry no Composer draft or file-reference data.
If renderer smart Stop undoes an unanswered user turn, restoration comes from
the renderer's session/turn-scoped pre-serialization snapshot; the durable
removal no longer requires a full transcript rewrite. The renderer first calls
`session/deleteTailFrom` with the first row it is about to drop as the anchor;
the host resolves that row's byte offset and physically cuts the tail. A
refusal (missing anchor, a compaction in or depending on the tail, an unsettled
snapshot or inflight checkpoint, or a protected collaboration message) falls
back to `session/replaceMessages`, which rewrites from the full durable
transcript (`session.get` without a window) merged with the live rows, never
from the renderer's paged, display-capped window, and re-evaluates on that
merge: a reply row that landed between the abort and the read turns the undo
into a settle (D299). Neither the protocol version nor the publish rule
changes: the renderer restores the draft only after the durable write
succeeds. A Stop that finds a started reply settles it in renderer memory only
(streaming assistant → `aborted`, running tools → error) and performs no
transcript rewrite; the durable copy is the runtime's own aborted final row or, if that
never arrives, the host's promoted in-flight checkpoint.

### 5.4 compact (protocol v10)

```ts
type AgentCompactRequest = { sessionId: string };
type AgentCompactResponse = { accepted: boolean };
```

`pi-desktop/agent/compact` is a **retired compatibility surface** (ADR 0355):
the channel stays registered so older callers fail explicitly instead of
silently. Every invocation — idle or busy, desktop or native session —
rejects with `CONTEXT_COMPACTION_RETIRED` and the actionable rebuild
guidance; no host read, sidecar call, provider request, or mutation runs,
and no success is reported. The request/response types remain on the wire
for compatibility. The same retired error answers sidecar `agent.compact`,
RACP `session/compact`, remote `agentCompact`, and extension `ctx.compact`;
the MCP `pi_agent_compact` operation is removed from the catalog entirely.

### 5.4a rebuildContext

```ts
type ContextRebuildMode = "task_flow" | "message_flow" | "hybrid";
type AgentRebuildContextRequest = {
  sessionId: string;
  mode?: ContextRebuildMode;
  anchorMessageId?: string;
};
type AgentRebuildContextResponse = { accepted: boolean };
```

`pi-desktop/agent/rebuildContext` requests the one manual context rebuild
for one session (**D671**, ADR 0344, runtime §5.1a). The request shape is
source-compatible: the optional `mode` field remains, new manual requests
carry none, and a valid `mode` supplied by an older caller is ignored on a
new manual rebuild — it does not select the projection; a value outside
`ContextRebuildMode` is refused with `INVALID_ARGUMENT` instead of being
defaulted, exactly as before. A new manual rebuild appends the same
`strategy: "task_flow"` checkpoint family recording
`details.rebuildMode: "hybrid"` for the single projection installed; a
historical record's `rebuildMode` (`"task_flow"` or `"message_flow"`) keeps
its former reading unchanged. It reuses the §5.4 error
envelope and the same provider/session configuration requirement; the sidecar
handler is `agent.rebuildContext`. The projection starts from the most recent
actual compaction checkpoint plus the raw transcript rows after its boundary,
or from the full raw transcript when no actual compaction exists; earlier
`task_flow` / `context_restore` records are not a source, so a rebuild after a
compaction never resurrects raw rows from before that boundary.

The optional `anchorMessageId` is an inclusive end: when present (the last
durable message id of the chosen assistant turn), the transcript head through
the anchor is projected and every row after it is kept verbatim raw; when
absent on an idle session, the rebuild projects through the tail (a
non-anchored request accepted while busy freezes its prefix instead — see
below). An anchor that is not found in the transcript is refused and installs
nothing.

An active turn is not a refusal here. The request is accepted
(`accepted: true`) and the rebuild is queued to the next safe turn boundary,
after the running assistant turn and its tool results settle and before the
next provider request, so no context is swapped under a live stream. An idle
session rebuilds at once.
A non-anchored request accepted while a turn is running additionally freezes
its safe prefix at acceptance (runtime §5.1a, **D683**): the queued rebuild
installs against that frozen prefix — the projection boundary — at the next
safe boundary, while rows recorded after acceptance ride raw inside the
installed checkpoint's `retainedTail` suffix (the checkpoint is physically
filed at the drain capture's boundary; runtime §5.1a). An idle request and an
explicitly anchored request are unchanged, and undo (§5.4b) keeps its existing
drain.

The call is not a status poll: it resolves once the request is admitted, not
when the checkpoint exists, because a streaming session admits a rebuild long
before its safe boundary arrives. The installed checkpoint is reported as the
`compaction_start` / `compaction_end` pair with `strategy: "task_flow"` for
the single manual projection (runtime §5.1a); a historical installed mark's
optional `rebuildMode` names the projection that ran. It needs no provider-inclusive budget at all: `agent.compact`
spends a model request, while this call only acknowledges a queue, so it keeps
the ordinary transport deadline. An uncertain deadline is reconciled against a
landed task-flow checkpoint rather
than the acknowledgement: the host re-reads the session and reports success only
when a `strategy: "task_flow"` checkpoint it did not see before is now present.
For a new manual rebuild that checkpoint is identified by
`rebuildMode: "hybrid"`, never by matching a caller-supplied `mode` (which
the rebuild ignores); a historical record's `rebuildMode` keeps its former
matching reading, with an absent value read as `task_flow`.

A refusal the handler itself reported, such as `CAPABILITY_UNAVAILABLE` or a
session that cannot launch, is never reconciled this way.

The response reports admission only. The checkpoint's details, the projection
counts, its recorded projection metadata (a historical record's
`rebuildMode`), and the replay tail are the durable
`details` described in runtime §5.1a; the request and the event names are the
whole IPC contract, and a rebuild that fails installs nothing, with no
in-memory switch and no summary, trimming, or other-projection fallback.

### 5.4b undoContextRebuild

```ts
type AgentUndoContextRebuildRequest = { sessionId: string };
type AgentUndoContextRebuildResponse = { accepted: boolean };
```

`pi-desktop/agent/undoContextRebuild` inverts the one active context rebuild —
including one installed under the historical two-mode choice — for one
session (**D672**, ADR 0344, runtime §5.1b). It reuses the §5.4 error envelope and the same
provider/session configuration requirement; the sidecar handler is
`agent.undoContextRebuild`.

An active turn is not a refusal here either: the request is accepted
(`accepted: true`) and queued to the same safe boundary as rebuildContext,
after the running assistant turn and its tool results settle and before the
next provider request, so no context is swapped under a live stream; an idle
session applies at once. A request with no active rebuild is refused through
the ordinary error envelope and appends nothing; it never reports a false
acceptance.

The reply resolves on admission, not on the checkpoint. The installed inverse
arrives as the `compaction_start` / `compaction_end` pair with
`strategy: "context_restore"`, never at queue time. It needs no provider budget
and keeps the ordinary transport deadline. An uncertain deadline is reconciled
against a newly landed `context_restore` checkpoint; a refusal the handler
itself reported is never reconciled this way.

The response reports admission only. The inverse's `undoOf` identity metadata and
replayable tail are the durable `details` described in runtime §5.1b; it records
no projection mode, the exact detail keys are runtime-owned, and undo appends
one checkpoint without deleting transcript rows or checkpoint history.

### 5.5 Plan and Goal checkpoint approval

Contract approval is separate from a tool permission. Plan and Goal share this
whole surface; `kind` is the only discriminator (**D198**). The renderer receives
the
host-written artifact metadata from the same Agent and resolves it through
typed preload IPC; it never changes the session mode optimistically. Contract
entry
and submission remain Agent/host operations, not renderer preload methods.

```ts
type PlanningState = "inactive" | "planning" | "awaiting_approval";

type ProposalKind = "plan" | "goal";

type GlobalPermissionMode = "ask" | "accept-edits" | "auto";

type PlanApprovalAction = "approve" | "reject";

type PlanProposalStatus =
  | "pending" | "approved" | "rejected"
  | "expired" | "interrupted";

type PlanExecutionState =
  | "queued" | "running" | "completed" | "interrupted";

// Historical (removed by D670 / ADR 0343 — legacy type residue): same shape
// for SubmitPlan and SubmitGoal; the tool name selects the kind.
type SubmitPlanInput = {
  title: string;
  markdown: string;
  question: string;
};

type PlanArtifact = {
  relativePath: string; // `.pi/plan/<unique-name>.md` or `.pi/goal/<unique-name>.md`
  sha256: string;
  sizeBytes: number;
};

type PlanProposal = {
  id: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  // Legacy rows written before the discriminator existed read back as `plan`.
  kind: ProposalKind;
  plan: string;
  markdown: string;
  title: string;
  question: string;
  status: PlanProposalStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  errorCode?: string;
  artifact?: PlanArtifact;
  version: number;
  executionId?: string;
  executionState?: PlanExecutionState;
};

type PlanExecution = {
  id: string;
  proposalId: string;
  sessionId: string;
  kind: ProposalKind;
  plan: string;
  title: string;
  question: string;
  artifact: PlanArtifact;
  targetPermissionMode: GlobalPermissionMode;
  state: PlanExecutionState;
};

type PlanningStateEvent = {
  sessionId: string;
  state: PlanningState;
  // Absent only for `inactive` transitions that carry no proposal.
  kind?: ProposalKind;
  proposalId?: string;
  title?: string;
  markdown?: string;
  question?: string;
  artifact?: PlanArtifact;
  version?: number;
  plan?: string;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  executionId?: string;
  executionState?: PlanExecutionState;
  proposal?: PlanProposal;
};

type PlansPendingResult = {
  plans: PlanProposal[];
  state?: PlanningState;
  // The contract being negotiated, for mode chip and approval copy.
  kind?: ProposalKind;
};

type PlanResolveIdentity = {
  proposalId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  version?: number;
};

type PlanResolveRequest =
  | (PlanResolveIdentity & {
      action: "approve";
      targetPermissionMode: GlobalPermissionMode;
    })
  | (PlanResolveIdentity & { action: "reject" });

type PlanResolutionResult = {
  ok: boolean;
  proposal: PlanProposal;
  state: PlanningState;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  execution?: PlanExecution;
};
```

Preload methods:

- `pi-desktop/plans/pending({ sessionId? }) -> PlansPendingResult`
- `pi-desktop/plans/resolve(PlanResolveRequest) -> PlanResolutionResult`

Electron forwards each host `plans.changed` notification unchanged to the
renderer through the stable shared `IPC.event.plansChanged` channel
(`pi-desktop/plans/event/changed`). This is the Plan/Goal change event surface;
the
renderer does not receive contract approval transitions as AgentEvent variants.
`plans.pending` returns only currently pending approval rows. Terminal
`plan_approvals` rows remain durable Host records, but are not renderer
hydration data; the renderer retains its latest contract snapshot only for the
current renderer lifetime while live `plans.changed` events arrive.

For `approve`, host-core and Electron require an explicit
`targetPermissionMode`; Electron never fills it from stored settings. The
renderer initializes each approval to Ask, which remains the product default,
and the host does not persist the selection as the next approval default.
`reject` carries no permission mode.
Responses with a wrong proposal, session, turn, tool-call, version, or expired
host-owned deadline fail with a stable Plan/Goal approval error. There is no
request-changes action.

### 5.5 getStatus

```ts
type AgentActivityAgent = {
  name: string;
  lastPhase?: "waiting-model" | "thinking" | "tool";
  lastToolName?: string;
};

type AgentActivity =
 | { phase: "starting"; since: number }
 | { phase: "waiting-model"; since: number }
 | { phase: "preparing"; since: number }
 | { phase: "compacting"; since: number;
     reason: "manual" | "threshold" | "overflow" }
 | { phase: "recovering"; since: number }
 | { phase: "retrying"; since: number; attempt: number;
     infinite?: boolean; retryDelayMs?: number; error?: AgentActivityError }
 | { phase: "waiting-subagents"; since: number; subagentCount: number;
     agents?: AgentActivityAgent[] };

type AgentStatus = {
 sessionId: string;
 isRunning: boolean;
 currentTurnId?: string;
 modelId?: string;
 pendingToolConfirmations: number;
 activity?: AgentActivity;
};
```

`agent/getStatus` is a pure read: it reports the existing runtime's
`isRunning`/`currentTurnId`/`activity`, or idle when no runtime exists, and
never creates one. The renderer uses it to restore a selected session's run
state after a renderer reload, when its in-memory run map starts empty and
the next live event may be arbitrarily far away. Selection awaits the
answer only while the run state is unknown — a state this renderer already
learned from the live stream costs no roundtrip — and awaits it *before*
issuing the opening detail read, so the cold-read `projectChildPayloads`
opt-in (ADR 0335 §11) additionally requires a *known* idle run state: a
restored running session reads full child rows and never carries a
`childPayloadProjected` window, a genuinely idle session keeps the reduced
read, and a still-unknown state (status budget spent or read failed) takes
the safe full read. The wait is bounded (250 ms UI budget, timer cleaned
up on settle): selection proceeds at the budget rather than stalling on a
slow or wedged read, and a still-valid reply arriving afterward restores
only the run state over the already-full rows. A reply that arrives after
a terminal or start event moved the session's run state, after the
session was deleted, or after a newer overlapping restore is stale and
applies nothing. A newer live status event always supplies the run flag
itself — a live idle status defeats a stale running reply and vice versa —
and its activity object is never overwritten by the reply. A failed read
is non-destructive: selection lands the full read and the failure is
logged with session/code/message only, never error details. Hover
prefetch never spends this read; it keeps the cheap projected read while
the run state is unknown, and selection upgrades from there (a projected
hover cache is not previewed under a restored running session). Remote
sessions take the same renderer call: the main-process backend router
routes `remote:`-prefixed ids to the registered remote backend, whose
`agentGetStatus` case answers from the remote host's own `session/get`
status — the local idle answer is never read for a remote session.

### 5.6 Turn queue (D375 / D386)

The Host owns the per-session prompt queue; the renderer mirrors it. A
Send-while-running pushes through `pi-desktop/agent/queue/push` and the
headless Agent Host module admits, orders, and drains the durable entries
(`turn_queue`, schema v18). Every change is fanned out as
`pi-desktop/agent/event/queueChanged`.

```ts
type AgentQueuePushRequest = {
  sessionId: string;
  content: string;
  attachments?: AgentPromptAttachment[];
  idempotencyKey?: string;
};

type QueuedTurnSummary = {
  id: string;         // the RACP turn id, stable from admission
  sessionId: string;
  content: string;
  attachments?: AgentPromptAttachment[];
  position: number;   // 1-based queue position
  priority?: number;  // set only for a promoted entry; the click order
  createdAt: string;
};

// pi-desktop/agent/queue/push       -> QueuedTurnSummary
// pi-desktop/agent/queue/list       -> { entries: QueuedTurnSummary[] }
// pi-desktop/agent/queue/remove     -> { ok: true }   (turnId)
// pi-desktop/agent/queue/prioritize -> { ok: true }   (turnId; "send now")
// pi-desktop/agent/queue/reorder    -> { moved: boolean } (turnId, direction)
// pi-desktop/agent/event/queueChanged -> { sessionId, entries }
```

`push` returns `AGENT_BUSY` with `queueFull` once a session holds eight
entries and `IDEMPOTENCY_CONFLICT` when a key is reused with other input.
`entries` arrive in delivery order: promoted entries first in ascending
`priority` (the order they were promoted), then every remaining entry by
`position`. `prioritize` appends an entry to the end of that priority block
and attempts steering delivery into the active runtime turn, refuses an entry
that already carries a priority with `CONFLICT`, and refuses a turn that is no
longer queued. Delivery runs outside the session admission lock, reserves only
the input being delivered, and never requests stop or abort. A queued input
with a different effective permission mode stays queued so its own grants are
preserved. Immediate promotion delivers only the paired caller's own input;
other principals retain the existing turn-boundary delivery and queue policy.
`reorder` swaps one non-promoted entry with its adjacent
non-promoted neighbour and reports `moved: false` for a promoted entry, a
missing entry, or a block/queue edge; a promoted entry is never a neighbour.
`remove` cancels an entry that has not started. A restored queue stays held
until the desktop attaches as the owner, so a reboot never starts work
unattended.

The promoted block is delivered as adjacent messages rather than as separate
turns: promoted entries join the active turn through the steering channel
when it accepts input. With no active turn, the first promoted entry starts
the turn and every later promoted entry is injected into that same turn
(`pi-desktop/agent/steer` with the running turn's id), so the transcript shows
the user rows in click order within one turn. An injected entry
leaves the queue and its own turn is canceled because it never runs on its own.
An entry the runtime refuses to accept stays queued and leaves at the next
boundary as its own turn.

The queue's delivery contract is frozen by ADR 0265. A turn's own settlement is
authoritative for the queue: the terminal event can be dropped (a terminal event
naming a turn Main no longer owns never reaches the module) or never emitted, so
the settlement closes the turn inside the module and releases the queue the turn
was holding.

### 5.7 Session collaboration projection

The renderer has one read-only Electron channel for the sidebar hover card:

```ts
// pi-desktop/session/collaboration({ sessionId }) -> SessionCollaborationSummary
type SessionCollaborationSummary = {
  sessionId: string;
  title: string;
  status: "idle" | "waiting_permission" |
    "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  observedAt: string;
  modelKey?: string;
  providerName?: string;
  modelName?: string;
  createdBySession?: { sessionId: string; title: string; available?: boolean };
  createdSessions?: Array<{ sessionId: string; title: string; available?: boolean }>;
  currentTask?: {
    messageId: string;
    senderSession: { sessionId: string; title: string; available?: boolean };
    text: string;
    status: string;
    turnId?: string;
    createdAt: string;
  };
  result?: { messageId: string; turnId?: string; status: string; text?: string; error?: string };
  recentExchanges: Array<{
    messageId: string;
    direction: "incoming" | "outgoing";
    peer: { sessionId: string; title: string; available?: boolean };
    kind: "task" | "message" | "completion";
    status: string;
    preview: string;
    createdAt: string;
  }>;
};
```

`available` is `false` when the referenced session was deleted or is otherwise
absent; the host then also falls back to the Session ID as the title. The
renderer renders an unavailable reference as text rather than a
keyboard-focusable navigation control, and activating a reference whose session
no longer exists reports a visible error instead of committing an empty
selection. Independently created sessions never receive a fabricated creator
reference. `session_collaboration_messages.source_session_id` intentionally has
no foreign key, so a delivery record survives deletion of its sender; such
references are reported as unavailable rather than removed.

Electron overlays live Agent status on the durable host projection, bounds the
exchange previews, and fetches it only while a session row is hovered or
focused. The renderer cannot invoke the host's mutating
`session.collaboration.*` methods. The plugin's `desktop.control` gateway is
the sole reviewed mutation surface and binds send/cancel authorization to the
active plugin Agent tool invocation.

A hover-card read that does not settle within the card's deadline is abandoned,
its late result is ignored, and the next bounded read is scheduled. While the
card is mounted but not visible (a hidden window, or a window without focus) the
loop keeps polling at a slower idle interval so a later focus change is picked
up. Polling still never overlaps reads and stops on unmount.

## 6. Agent Events

Pushed from main → renderer:

```ts
type AgentEventEnvelope = {
 sessionId: string;
 turnId?: string;
 ts: number;
 event: AgentEvent;
 /** Set on events emitted inside a subagent (D201, ADR 0062): the `Task` call
  * that spawned it, and the definition name. */
 parentToolCallId?: string;
 agentName?: string;
};

type AgentEvent =
 | { type: "agent_start" }
 | { type: "agent_end"; messageIds: string[] }
 | { type: "turn_start" }
 | { type: "turn_end"; subagentUsage?: MessageUsage }
 | { type: "message_start"; message: UiMessage }
 | { type: "message_update"; message: UiMessage;
     deltaText?: string; deltaThinking?: string;
     stream?: "delta"; resetText?: boolean; resetThinking?: boolean }
 | { type: "message_end"; message: UiMessage; replacesMessageId?: string }
 | { type: "message_revision_updated"; messageId: string; revisionRootId: string;
     revisionCount: number; activeRevision: number }
 | { type: "tool_start"; toolCallId: string; toolName: string; args: unknown }
 | { type: "tool_prepare"; toolCallId: string; toolName: string;
     taskTitle?: string; ready?: boolean }
 | { type: "tool_update"; toolCallId: string; partialResult?: unknown }
  | { type: "tool_end"; toolCallId: string; result: unknown; isError?: boolean;
      toolUsage?: ToolTokenUsage }
  | ({ type: "planning_state" } & Omit<PlanningStateEvent, "sessionId">)
  | { type: "tool_permission_request"; request: ToolPermissionRequest }
  | { type: "compaction_start";
     reason: "manual" | "threshold" | "overflow";
     strategy?: "summary" | "fresh_window" | "task_flow" | "context_restore" }
 | { type: "compaction_end";
     reason: "manual" | "threshold" | "overflow";
     strategy?: "summary" | "fresh_window" | "task_flow" | "context_restore";
     ok: boolean; tokensBefore?: number; firstKeptMessageId?: string;
     willRetry: boolean; fallback?: "retained_tail";
     mark?: { id: string; throughMessageId: string;
              generation: number; summaryTokens: number;
              summarized: boolean;
              strategy?: "summary" | "fresh_window" | "task_flow" | "context_restore";
              taskFlow?: TaskFlowStats;
              contextUsage?: { version: 1; beforeTokens: number;
                              afterTokens: number; measurement: "estimate" };
              fallback?: "retained_tail" };
     error?: { code: string; message: string } }
 | { type: "error"; error: AppError }
 | { type: "status"; status: AgentStatus };
```

> These are **UI-normalized events**, not a pass-through of raw pi events.
> `packages/agent-runtime` is responsible for mapping pi events to this model.

`tool_prepare` is transient and never durable: it reports a call whose identity
the model has settled while its arguments were still streaming, and its `ready`
frame reports the end of argument generation. The renderer uses it only to place
the call's row at its chronological position and to stop the preparing pulse;
`tool_start` still carries the complete arguments and replaces that row in
place, and a call that never runs leaves no row behind.

Append-only `message_update` frames set `stream: "delta"` and omit growing
`content` / `thinking` from `message`. Consumers apply `deltaText` /
`deltaThinking` onto the live row (replace instead of append when `resetText`
or `resetThinking` is set). An empty `deltaText` is a valid value of that
field: it reports growth the live row does not show, appends nothing, and keeps
the frame delta-shaped, so a delta frame may arrive with no text to apply at
all. No field and no protocol version changes. The runtime coalesces those
frames on the same ~16ms interval and flushes immediately before tool,
terminal, abort, error, and retry events.
`message_start` and `message_end` still carry a full `UiMessage`. Snapshot
replacements omit `stream`. These fields are additive in protocol v11 (D412).

`message_revision_updated` is the metadata-only archive event published after a
regenerate branch is saved. It carries the stamped message id, stable revision
family key, revision count, and active revision, but no message body. The
renderer patches only that revision stamp on an already visible user row —
including a rewritten id matched by its unique revision family — and preserves
the row's content, timestamp, status, and position. If the row is absent from a
bounded page, nothing is appended; the event also does not create live-tail
provenance, settle a turn, or change ordinary `message_end` semantics. Active,
retained, and cached views receive the same update.

`UiMessage.thinkingStatus` is a transient, renderer-only projection of the
assistant message's thinking generation phase: `streaming` while the model is
producing reasoning, `complete` once generation left thinking — a real text or
tool-call frame, the end of the block that is generating, a provider-attempt
teardown, or the terminal boundary — even when the provider never closes the
thinking block. The runtime emits the change even when the frame carries no
content delta, and the slimming/coalescing path preserves an explicit phase
instead of dropping it. The host ignores the field on ingress and never
persists it, so it adds no storage schema, no migration, and no protocol
version bump; rows restored from history carry no phase and use the documented
status fallback.

`status` events include an optional runtime-owned `activity` phase while a turn
is active. `starting` is the prompt handoff; `waiting-model` is the interval
after a provider request is issued and before the first assistant event;
`preparing` is the gap after a tool batch and before the next provider request;
`compacting` is an in-progress context checkpoint (a queued rebuild or
undo draining at its safe boundary; summary compaction is retired, ADR 0355); `recovering` is the silent-turn re-run; `retrying` is an abortable
provider backoff; and `waiting-subagents` is a parent wait on delegated work,
with a live running count and each target's latest coarse child action (waiting
for the model, thinking, or the current tool). The renderer keeps this status
per session and renders it as a compact inline row. The phase is cleared when
assistant or tool activity starts, or when the turn reaches a terminal event.
These phases explain quiet intervals; they do not replace message/tool
lifecycle events or imply a percentage of completion.

Separate from these phases, a running runtime-owned handoff summary
attempt emits the transient `handoff_activity` event (ADR 0360):
operating frames (`generating` first send, `retrying` later sends) only
while a summary send is actually in flight, plus exactly one terminal
frame (`completed` | `cancelled` | `failed` with `disposition`).
`HandoffActivityStatus` carries the stable `operationId`, `owner`
(`main` | `delegate`), candidate `generation`, real 1-based `attempt`
and `maxAttempts`, and `startedAt`; terminal frames add `endedAt`,
`continued` (true only on `completed`), and, for `failed`, the short
`errorCode` category (`summary-failed` | `invalid-output` |
`install-failed` — a boundary that sends nothing emits no frame, so no
no-send outcome ever appears here). The envelope carries session/delegation identity.
Frames for either owner (`main` or `delegate`) may carry three
optional, independently omittable numeric trigger-evidence fields,
frozen once per operation and identical on every frame of that
operation, each only when actually known: `thresholdTokens` (the
actual resolved token threshold that fired the attempt — a percent
trigger arrives already resolved to tokens, never the stored percent),
and `estimatedContextTokens` (the occupancy estimate at decision time,
the same number the trigger decision and hard-limit guard used; for
main, `budget.tokens`). `latestMeasuredContextTokens`, when present,
is the raw latest real provider usage participating in that estimate
(its anchor), and is absent when there is no anchor. It is a component
readout, not a subtotal: consumers must not sum or reconcile the three
against each other. Older producers omit some or all three and older
consumers ignore them; no summary body is ever carried.
The event is never persisted as a transcript row and never carries
summary text; boundaries that never send emit nothing.

`planning_state` is the agent-runtime's local planning projection. Its optional
proposal and execution fields mirror the shared `PlanningStateEvent` shape
(`proposal`, `executionId`, and `executionState`). The full approved execution
descriptor uses `PlanExecution` and is carried by the host result/notification.
The authoritative host approval/queue transition is the separate `plans.changed`
notification forwarded through `IPC.event.plansChanged`.
`tools.output` is a host notification consumed by `packages/agent-runtime`
while a Bash tool runs; it is not an AgentEvent.

`turn_end` closes one model/tool turn but is not a terminal desktop run event:
another provider request may follow immediately. Renderer busy state and
durable turn completion therefore settle only on `agent_end` or `error`.
Checkpoint installation is always inline: `compaction_start` keeps the run
busy and the operation settles on its matching `compaction_end`. There is no
pre-computed phase to distinguish (D203), and no automatic threshold or
overflow compaction remains to run ahead of the boundary (ADR 0355).

`compaction_end.mark` is present whenever a checkpoint was installed. It is the
renderer's whole view of that compaction: `id`, the `throughMessageId` anchor the
transcript row sits after, `throughCoord` (host-stamped effective canonical
coordinate of that anchor row — the same normalized coordinate the host serves
on the row itself, so a legacy-prefix rebuild places after the last legacy row
rather than inside the stamped suffix — absent on legacy records/old-host
returns, in which case anchor placement applies), and, only on a busy
rebuild whose frozen projection cut stops short of the physical filing
row, `logicalThroughMessageId` with `logicalThroughCoord` /
`logicalThroughPosition` (the host-derived coordinates of that logical
row; the divider sits after it, while `throughMessageId` and its
coordinates keep naming the durable filing boundary), `throughPosition`
(the structured tuple of the filing row, projected by id at read;
absent when that row is unknown), `generation` (how many checkpoints this session has
installed), `summaryTokens` (the summary's estimated context cost), `summarized`
(`false` when the window rolled over without asking the model for a summary),
`fallback` (`"retained_tail"` when summary generation failed and the checkpoint
carries only a recovery notice plus a retained tail; the row labels it as a
failed summary, never as a summary of N tokens), `strategy` (the checkpoint
family, absent on records written before it was stamped, where an absent value
reads as `summary`; `context_restore` is the inverse snapshot of a task-flow
rebuild and names no older rebuild to restore), and `taskFlow` (`version: 1`
counts, present only on a `task_flow` mark and never conversation text; runtime
§5.1a defines them), and `rebuildMode` — `"hybrid"` on a new manual rebuild's
mark, the projection that ran (`"task_flow"` or `"message_flow"`) on a
historical one, never on `context_restore` or the compaction families; a
record without it reads as `task_flow`. An undo mark carries no such field.
`contextUsage` is the optional before/after model-input
estimate of the installed checkpoint — `version: 1`, `beforeTokens`, and
`afterTokens` with `measurement: "estimate"` — and appears on every checkpoint
family whose record carries it, ordinary compaction included. Both numbers come
from the runtime's own context-budget estimator over the current and candidate
request input, including system prompt and tool definitions, never from
provider-billed usage or message counts; an older or malformed record has no
value rather than a fabricated zero. The mark is built only after the append
succeeds, so a refused or failed checkpoint emits no estimate. The
record itself is not carried — its summary and retained tail are far larger
than an event should be — and is instead read from `SessionDetail.compactions`
on session open or fork. A mark for an installed main-session handoff
additionally carries `mainHandoff: { version: 1, generation }` — the
validated identity projection of the checkpoint's `details.mainHandoff`
record, present on no other family (a manual rebuild in the same
`task_flow`/`message_flow` family carries none) — so the handoff row can
precede the manual-rebuild rendering without reading the record (ADR 0360).
Since ADR 0364 the identity may also carry optional frozen
`handoffActivity` timing (`startedAt`/`endedAt`/`attempts`/`maxAttempts`
plus the optional trigger-evidence numbers above, salvaged independently
by `sanitizeDelegationHandoffActivityTiming` — a corrupt optional field
never invalidates the checkpoint, and legacy records without the field
remain valid); the durable delegate checkpoint record
(`DelegationHandoffCheckpoint.handoffActivity`, ADR 0333) carries the
same optional timing shape. A `context_restore` mark installs the inverse but is
not an actual compaction: readers exclude it from the ordinary compaction count
and it draws no rebuild row.

`strategy` names the family on both events too: a `task_flow` rebuild and a
`context_restore` undo are the families whose `compaction_start` is not emitted
when the request arrives, because each is admitted and queued and the pair is
emitted only when it runs at its safe boundary. Both events then carry the
operation's strategy, so a queued request whose turn is aborted or disposed
settles through an `ok: false` end carrying the `TURN_ABORTED` code instead of
leaving the renderer waiting. The single manual rebuild queues the same way
and reports the same family; historical `rebuildMode` distinguishes the
projection that ran, never the strategy.

Stored `fallback: "retained_tail"` checkpoints from before the retirement
(ADR 0355) still replay their retained window; no new fallback checkpoint is
ever produced, and no lifecycle event claims one.

Provider `error` events may include bounded diagnostic fields in
`AppError.details`: `phase` (`request` or `stream`), `providerStatus`,
`providerCode`, `providerWaitMs`, `streamMs`, `retryAttempt`, and, for a
network failure, `networkCategory`, `networkCode`, `networkSyscall`,
`networkHost` and `networkRoute` plus the request correlation fields
`requestMessages`,
`requestBytes` and `compactionGeneration`. These fields are additive and
redacted; they never carry credentials or an unrestricted provider response,
and the request fields are counts and byte sizes only. A transient stream
failure may be replayed once inside the
same turn without a terminal `error` event or a duplicate assistant message.
The second failure emits the terminal normalized `STREAM_FAILED` error.

## 6a. Notification API (D117, protocol v4)

Durable inbox requests are allowlisted preload invokes that Electron forwards
to the singular host RPC domain without renderer access to SQLite:

- `pi-desktop/notification/list({ unreadOnly?, limit? })`
- `pi-desktop/notification/markRead({ id })`
- `pi-desktop/notification/markAllRead()`
- `pi-desktop/notification/clear()`

The renderer invokes
`pi-desktop/notification/setViewingSession({ sessionId })` whenever the chat
page's active session changes; `sessionId: null` clears the viewing context on
non-chat pages. A renderer-originated `agent/prompt` also carries a matching
`viewingSessionId` snapshot, which Electron installs before asynchronous turn
setup so a fast completion cannot beat the viewing-context update. Electron
combines this hint with Main-owned window visibility/focus at the terminal event
boundary. Missing, null, or mismatched context fails safe to notification. It
also invokes
`pi-desktop/notification/showNative({ id, sessionId, kind, title, body, createdAt? })`
after localizing a new record, where `kind` is `"task" | "interactive"` and
`createdAt` is the durable task timestamp when available. Main keeps a
`dismissedBefore` watermark for successful mark-all-read/clear actions and
rejects task deliveries at or before that timestamp; individual acknowledgements
use the durable id as a tombstone. This prevents a delayed renderer or host
replay from resurfacing an already acknowledged banner. This Electron-only
request never crosses into the host RPC domain.

```ts
type AppNotification = {
  id: string;
  kind: "task.completed" | "task.failed";
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  errorCode?: string;
  createdAt: string;
  readAt?: string | null;
};

type NotificationListResult = {
  notifications: AppNotification[];
  unreadCount: number;
};

type NotificationChangedEvent = {
  notification: AppNotification;
};

type NotificationActivatedEvent = {
  id: string;
  sessionId: string;
};

type SessionsChangedEvent = {
  reason: "plugin.session.import" | "plugin.session.importBatch" |
    "plugin.session.rename" | "plugin.session.delete";
  pluginId: string;
};
```

Main sends two events:

- `pi-desktop/notification/event/changed` after `session.endTurn` returns a
  newly inserted record. Renderer merges the record into its bounded local list
  and recalculates the exact unread count. A terminal result already visible in
  the focused current chat, repeated terminal updates, and aborted turns emit
  nothing.
- The durable `id` is the renderer and Electron native-delivery idempotency key.
  A repeated `notification.changed` payload for an id already present in the
  local list is a no-op; a delayed payload whose row was acknowledged or
  cleared is ignored and must not recreate the row or its sidebar outcome.
- `pi-desktop/notification/event/activated` after the user clicks Electron's
  native system notification. Renderer follows its existing session-selection
  path, including project activation for a project-bound session.
- `pi-desktop/notification/event/sound` is a payload-free, one-way cue for a
  plugin-native notification that Electron successfully showed. Renderer plays
  the shared soft chime; the event carries no notification content and creates
  no inbox row. Native task, interactive, and plugin banners are silent so the
  in-app chime is not doubled by a platform-specific sound.

Plugin-owned session mutations additionally emit
`pi-desktop/session/event/changed` after a successful write. The renderer
handles this host-owned event by calling its existing `refreshSessions()` path;
plugins never send a sidebar event and a skipped import does not emit one.

Calls to the renderer store's `refreshSessions()` action have at most one
session-list request in flight per store instance. Calls arriving while that
request is running share one follow-up request; their promises resolve
after that later response is committed, rather than accepting the older read.
Further calls during the follow-up form the next batch. Each batch commits
once, and a failed batch does not prevent a queued or later refresh. An import
refresh retains its own pre-refresh session baseline and project-reveal intent,
even if an earlier ordinary refresh already observed the imported rows.
Ordinary refreshes do not gain import-reveal behavior or change the current
session, project, or page. Bursts from parallel plugin workers therefore remain
current without issuing overlapping full-list reads within this refresh path.
Bootstrap and provider-refresh snapshots remain independent reads.

Electron owns the native surface while the renderer derives localized
title/body text from the structured record. Electron accepts `showNative` only
for a valid notification/session pair. For `kind: "task"`, it shows a native
notification only while the main window is unfocused; for `kind: "interactive"`,
it preserves the exact-visible-session suppression while allowing a focused
background session to alert. In both cases the platform API is best-effort,
and a shown notification restores/shows and focuses the window before emitting
`activated`. No permission, scheduled-reminder, or plugin source enters the
task notification contract. Native delivery is best-effort; the durable
inbox remains authoritative when the OS suppresses a banner. On Windows,
Electron Main registers `net.aiuo.pi-desktop` as the process AppUserModelID
before readiness and before any window is created. The ID matches the NSIS
package identity so notification attribution, notification settings, taskbar
grouping, and installed shortcuts resolve to `PI-Desktop`, never the stock
Electron host.

Task native objects are retained by durable notification id, with at most one
live object per id. Replayed `showNative` requests do not create a second
object. A successful `notification.markRead`, `notification.markAllRead`, or
`notification.clear` closes matching task objects (and leaves an id tombstone
long enough to reject late delivery); a failed host mutation does not dismiss
the object optimistically. Interactive prompt notifications use a separate
transient registry and are not affected by task inbox mutations.

The viewing-session hint is advisory and fail-safe: missing, stale, hidden, or
unfocused renderer state creates the durable notification. Suppression occurs
only when the main window is visible and focused and the reported chat session
matches the finishing session. Window creation, renderer reload, and renderer
process loss clear the hint before any later terminal event is evaluated.

## 7. Session API

```ts
type SessionSummary = {
 id: string;
 title: string;
 messageCount: number;
 projectPath?: string;
 modelId?: string;
 providerId?: string;
  mode: "plan" | "goal" | "agent";
 thinkingLevel: SessionThinkingLevel;
 supportsReasoning?: boolean;
 supportedThinkingLevels?: ThinkingLevel[];
 updatedAt: string;
 createdAt: string;
 /** Isolated sessions only (ADR 0329); never carries a filesystem path. */
 worktree?: {
  branch: string;
  status: "creating" | "active" | "conflict" | "merged" | "missing";
  setupStatus?: "none" | "running" | "ok" | "failed" | null;
 };
};

type SessionMessageOrigin = {
 messageId: string;
 sourceSessionId: string;
 sourceTitle: string;
 targetSessionId: string;
 kind: "task" | "message" | "completion";
 replyToMessageId?: string;
};

type UiMessage = {
 id: string;
 role: "user" | "assistant" | "system" | "tool";
 content: string;
 /** Host-authenticated session collaboration origin; absent for human input. */
 sessionMessage?: SessionMessageOrigin;
 thinking?: string; // assistant reasoning, never folded into content
 thinkingStatus?: "streaming" | "complete"; // transient block-level thinking phase; never persisted
 usage?: MessageUsage; // provider-reported assistant usage
 responseDurationMs?: number; // elapsed assistant response duration (timing display)
 providerWaitMs?: number; // request start to first model response event
 modelStreamDurationMs?: number; // streamed thinking and answer duration
 responseOutputTokens?: number; // estimated partial output when stop has no final usage
 toolName?: string;
 toolCallId?: string;
 providerToolCallId?: string; // provider-issued id, preserved verbatim as transcript meta; never a query/identity/permission key
 toolArgs?: unknown;
 toolResult?: unknown;
 toolUsage?: ToolTokenUsage; // estimated tool call/result footprint
 error?: AppError;  // structured failure owned by this assistant turn
/** Durable one-based first-announcement coordinate; absent on legacy rows. */
announceOrder?: number;
 createdAt: string;
 // Rows produced inside a subagent (D201, ADR 0062); absent on the session's own
 parentToolCallId?: string;   // `Task` call that spawned the delegate
 agentName?: string;          // delegate definition name
/** Wire-only marker replacing a projected child row's bulk payload (ADR 0335 §11); absent on every unprojected row. */
childPayloadSummary?: { hasContent: boolean; hasThinking: boolean };
 // status/tool fields omitted here
};

type ToolTokenUsage = {
 argumentTokens: number;
 resultTokens: number;
 totalTokens: number;
 estimated: true;
};

type SessionDetail = SessionSummary & {
  messages: UiMessage[];
  /** Historical (removed by D670 / ADR 0343): authoritative metadata for SubmitPlan/SubmitGoal calls in this page. */
  planHistory?: Array<{ proposal: PlanProposal; superseded: boolean }>;
  /** Zero-based start offset when the renderer received a bounded page. */
  messageStart?: number;
  /** True when an older page can be requested with session.get. */
  hasMoreBefore?: boolean;
  /** Echo of the scope this page answered, when the caller named one (ADR 0335). */
  historyScope?: SessionHistoryScope;
  /** Every Task / Task(resume) message of the chain, outside the page budget
   *  (delegation scope only). */
  historyContext?: UiMessage[];
  /** Physical opening of each chain Task / Task(resume) run (ADR 0341):
   *  chain-global indexes, never page bounds, and no fabricated child index for
   *  a run without a selected child. Delegation scope only; omitted when absent. */
  historyRuns?: SessionHistoryRun[];
  /** Canonical announcement-rank space; absence is the legacy physical read. */
  order?: "announce";
};

type SessionHistoryRun = {
  callId: string;
  taskMessageId: string;
  /** Physical index of the run's own Task row. */
  taskIndex: number;
  /** Smallest selected child index of this run, omitted when it has none. */
  firstChildIndex?: number;
  /** Zero-based canonical Task rank; set only when `order === "announce"`. */
  taskRank?: number;
  /** Zero-based rank of the first selected child, when it has one. */
  firstChildRank?: number;
};

type SessionHistoryScope =
  | { kind: "main" }                    // top-level records only
  | { kind: "delegation"; id: string }; // stable delegationId or legacy Task toolCallId
```

Historical contract reads attach `planHistory` only for submission call IDs in
that session's returned page. SQLite supplies the current approval status,
exact Markdown snapshot, artifact path, and same-kind supersession; original
JSONL tool results stay immutable. Display content caps do not truncate these
bounded contract snapshots (submission already enforces the Markdown limit).
This additive field is optional for older/native hosts and empty forks: no
approval record is copied or inferred from tool output or artifact filenames.
The renderer may attach it to `UiMessage.planHistory` as display-only metadata;
it must never persist that projection as model evidence.


`messageCount` is the host-authoritative count of messages in the current
canonical transcript. The renderer uses it to distinguish an empty durable
session from a session whose title still looks untitled; title text is not a
session-state signal.

Electron main enriches session list/get/create/fork/configure results with
effective reasoning capability from the local models.dev record for that
session's exact provider/API URL and model. Sessions without a pinned
`providerId`/`modelId` inherit the app default provider/model for this
enrichment only. Desktop session create writes the then-current default (or an
explicit Composer draft override) into the durable ids; later default-model
changes do not rewrite an already created session. A home draft with no session
still follows the live default. An ID absent from the snapshot, or a session with no resolvable
default, gets `supportsReasoning: false` and `off`; cached/provider claims do
not replace catalog semantics. The Rust host remains authoritative only for the
durable `thinkingLevel`.

The global plugin launcher uses Electron-only allowlisted channels:

- `pi-desktop/pluginLauncher/toggle` shows or hides the centered utility window
- `pi-desktop/pluginLauncher/dismiss` hides it only when invoked by that window
- `pi-desktop/pluginLauncher/event/shown` resets its query, reloads installed
  plugins, and restores input focus after every invocation

The launcher reuses `plugin/list` and `plugin/openPanel`; it adds no host-core
plugin RPC. The Electron main process also calls the additive host method
`keyboard.setGlobalShortcut({ binding })` to enable the Windows-only fallback
for the reserved `Alt+Space` binding. Host-core emits the notification
`keyboard.shortcut({ binding: "Alt+Space" })` when its low-level Windows
keyboard hook detects the chord; the hook consumes that chord so the active
window system menu does not open. Non-Windows hosts treat the method as a
no-op. `responseDurationMs` and `responseOutputTokens` are optional transcript
  metadata persisted in message metadata, so protocol v11 and storage schema v16
remain unchanged.

The Settings font picker (ADR 0083) reads installed system font families
through one Electron-only allowlisted channel:

- `pi-desktop/app/systemFonts` returns `string[]` of installed system font
  family names (platform tooling in Electron main — `system_profiler` on
  macOS as the fallback only, with `osascript` JXA bridging the fast CoreText
  query `CTFontManagerCopyAvailableFontFamilyNames` as the primary path,
  PowerShell on Windows, `fc-list` on Linux), deduplicated, sorted, with
  hidden `.`-prefixed families excluded. The main process caches the result
  for 60 seconds; failures resolve to `[]`. The host RPC and protocol version
  are unchanged.

Minimal interface:

- `session/list`
- `session/create` — optional `isolated: true` with a `projectPath` creates
  the session in its own git worktree (ADR 0329); a refusal surfaces the host's
  `WORKTREE_*` code
- `session/open(sessionId)` — validate and select an existing durable session
  through the reviewed desktop-control path; it does not create or mutate the
  session
- `session/fork({ sessionId, title?, throughMessageId?, messageLimit?, contentLimit? }) -> { session: SessionDetail }`
  — main forwards the two optional bounds to `session.fork` and rejects a bound
  that is not a positive integer with `INVALID_ARGUMENT`. The desktop requests
  the newest page so a long branch does not cross the boundary twice; the child
  is still stored in full and older pages come from `session/get` windows.
  Callers that send no bound keep the legacy whole-transcript answer.
- `session/get({ id, messageBefore?, messageAround?, messageLimit?, contentLimit?, historyScope?, announceOrder?, projectChildPayloads? }) -> SessionDetail` — without
  read-window options returns the complete UI projection; with them returns a
  bounded newest/older page plus `messageStart` and `hasMoreBefore`. The
  content limit applies only to display values and never changes the lossless
  transcript or model context. `messageBefore` and `messageStart` are physical
  message-line positions in the transcript file, not deduplicated index counts.
  `messageAround` centers a bounded read on a stable message ID; it requires
  `messageLimit` and cannot accompany `messageBefore`. A missing target returns
  no session. Only the selected user/assistant text bypasses the display cap.
  Bounded responses also include exclusive `messageEnd` and `hasMoreAfter` for
  forward paging; reading windows never replace the live transcript cache.
  A nested target may also return `navigationParent`, the latest capped owning
  Task `UiMessage`, so search can show a target before any child history exists.
  It is display context outside the physical page, not an extra history line.
  Optional `historyScope` (ADR 0335) names the surface the page is for: `main`
  selects physical rows without `parentToolCallId` and budgets those selected
  top-level records; a `delegation` page accepts a chain's stable `delegationId`
  or its legacy `Task` toolCallId and returns that chain's direct child rows
  across all resume runs, with every `Task` / `Task(resume)` message of that
  chain in `historyContext`. An id that resolves to no chain returns no session,
  like a missing `messageAround` target; a chain that resolves but has produced
  no child row yet returns an empty page instead. The echoed `historyScope` is
  canonical — the earliest root dispatch's `delegationId`, or that root's
  toolCallId when none was recorded — not the id the caller sent. A `main` page
  that centres on a nested target centres on the owning top-level root's
  neighborhood and still reports `navigationParent` (the direct parent `Task`
  call), so a nested search hit opens the main pane where the owning dispatch
  lives and the renderer switches to the `delegation` scope of
  `navigationParent.toolCallId` to show the child itself. Omitting `historyScope`
  is the unfiltered contract above. The main transcript and a delegation panel
  therefore read, page, and restore their own history: ordinary paging and
  search navigation share one main reading view, and an open subagent tab keeps
  its own loaded rows and identity when that view changes.
  `historyContext` is omitted when empty: a resolved `delegation` page always
  carries at least the chain's `Task` / `Task(resume)` rows, while `main` and
  unscoped reads omit the field. An empty context is an id that resolved to no
  chain, and that read returns no session instead of an empty page.
  `historyScope` crosses IPC only through
  `normalizeSessionHistoryScope`, which resolves an untrusted or malformed
  value to `undefined` — the unfiltered read above, never a silently filtered
  one. A delegation id is trimmed and limited to 512 characters; an empty or
  otherwise invalid id falls back to the legacy read instead of an empty
  delegation page.
  `announceOrder: true` is the renderer's opt-in for a bounded delegation read
  (ADR 0348). Only a transcript with stored announcement coordinates and a
  positive `messageLimit` answers with `order: "announce"`. In that space
  `messageStart` / `messageEnd` are zero-based rank cursors, `historyRuns`
  adds `taskRank` / `firstChildRank`, and rows carry one-based
  `announceOrder`. Canonical rows carry the host-served structured
  `canonicalPosition` tuple (ADR 0352): `(contextAnchor ?? announceOrder,
  contextAnchor ? announceOrder : 0)` for stamped rows,
  `(effectiveCoord, 0)` for legacy rows. The renderer orders canonical
  rows by that tuple — identical for live rows, which derive it from
  `contextAnchor`/`announceOrder` — and never derives another rank. The
  write-once stamp inside the tuple remains the local order component
  and the seed currency; `canonicalCoord` is retained only as the legacy
  scalar for older clients and never overrides `canonicalPosition`. The
  host's rank cursors and `historyRuns.taskRank` / `firstChildRank` still
  govern paging and Task prompt visibility; they are not row sort keys. A row
  without a stamp keeps the host array order, which is the explicit
  legacy/native path; no position is interpolated from a page cursor or a
  page-local index. The physical `taskIndex` / `firstChildIndex` fields stay.
  Absence of `order` is the legacy physical contract, unchanged for unbounded,
  main, and old-session reads. Only the literal `true` is normalized; remote
  and native reads do not send this option.
  `projectChildPayloads: true` is the renderer's opt-in for a bounded
  *latest* `main` display read only (ADR 0335 §11). Only the literal
  `true` is normalized; absence — or any other value — is the legacy read
  exactly as above. The host projects only when every condition holds:
  local host, `historyScope: { kind: "main" }`, a positive `messageLimit`,
  and no `messageBefore`, no `messageAround`, and no `announceOrder`. A
  `before` page, an `around` read, an announce-ordered read, a
  `delegation` read, and every unscoped/full read never project. Remote
  and native backends do not send this option. In a projected answer each
  selected child row keeps its position, count, and semantic facts (id,
  role, ownership, agent/tool identity and status) while its bulk payload
  is replaced on the wire by `childPayloadSummary: { hasContent,
  hasThinking }` on `UiMessage` — booleans stating whether the persisted
  row carries content/thinking. Top-level rows (including the owning
  `Task` rows), nested `Task`-family rows, and row forms the host does
  not project are returned unprojected and unmarked. Projection is
  wire/display shaping only: persisted rows, physical coordinates and
  cursors (`messageStart`/`messageEnd`/`hasMoreBefore`/`hasMoreAfter`),
  and model context are unchanged. A projected child never renders
  standalone in the main transcript — it stays folded under its `Task`
  card — and the delegation panel keeps reading the unprojected rows
  independently. Rollback is additive in both directions: an older host
  that does not know the field answers the legacy page (the renderer
  tolerates unmarked children), and an older renderer that never sends
  it keeps today's exact answers from a new host. No protocol version
  bump.
  A delegation-scoped read first waits for a session fence: the appends this
  session already had queued are written before the host read, and the drain
  stops once that snapshot is written, so an unrelated conversation's queue or a
  row appended afterwards cannot extend the read. Work queued ahead of the
  snapshot still drains first, because the queue writes in order. The fence
  reports appends it could not write — a paused host or a quarantined append —
  and the read still answers, with that outcome logged; `main` and unscoped reads
  are not fenced this way.
- `session/statistics({ id, messageBefore })` (`sessionGetStatistics`) — the
  inspector's narrow earlier-rows read: `messageBefore` is a mandatory
  non-negative integer physical exclusive boundary. The renderer supplies
  the optional `boundaryMessageId` anchor (empty string legal) when it can
  obtain the physical window's first-row id; the host then verifies that
  row exists and matches, failing with the exact `1008` / `STALE_BOUNDARY`
  code (visible, no fallback) on mismatch, and clamps as before when the
  anchor is absent or `null`. The token comes from the durable
  `session.get` response before live rows are merged and is carried with
  the window — never from `state.messages[0]`; it is supported for local
  latest physical windows only, not announce-order rank scopes. A local
  supported session answers `{ supported: true, rows, startsWithBoundary }`
  unchanged from the host's `session.getStatistics` (03-runtime/06);
  remote and native ids answer an explicit `{ supported: false }`. Main
  maps exactly `{ unsupportedReason: "ambiguousMessageIdentity" }`,
  `{ unsupportedReason: "legacyPackedIdentity" }`, and
  `{ unsupportedReason: "unstableSource" }` to `{ supported: false }`, and
  converts an older local host only on the exact `-32601` + `NOT_FOUND`
  pair. `supported: true` with `rows: null` means the host does not know
  the session — an error state (live window only), never a fallback
  signal — and only a literal `{ supported: false }` falls back to the
  legacy 1000/256 pager. An unknown reason, a malformed envelope, invalid
  parameters, a duplicate row id in the host response (a protocol error —
  the host guarantees canonical ids), and decode/IO/permission/timeout
  failures surface with no silent fallback. Closing the inspector or
  switching sessions aborts the read and discards its result.
- `session/search({ query, offset? }) -> SessionSearchPage` forwards to
  `search.sessions`; host-core owns discovery, counts, filtering, and pagination.
- `session/searchContext(SessionSearchContextRequest) -> SessionSearchContext`
  forwards to `search.context`. This read-only text window is separate from
  `session/get` and must never enter the renderer's live transcript cache.
  Both channels are explicitly included in the preload IPC allowlist.
- `session/delete`
- `session/deleteMessages({ sessionId, messageId, scope?, expectedRevision? }) -> SessionDeleteMessagesResult`
  keeps one desktop IPC channel with an optional `scope` (ADR 0349) and
  returns the same `{ ok, sessionId, deletedIds, keptCount, lastSeq }` for
  every scope. The renderer ships only the target id plus the optional scope
  fields. Electron main validates the shape strictly before the fence or
  host call (a present scope must be one of the three ranges,
  `expectedRevision` is a positive integer required for `"revision"` and
  rejected on every other request, and malformed input is
  `INVALID_ARGUMENT` with no fence or host call), then routes by presence of
  scope: with `scope` omitted it calls the unchanged ids-only host
  `session.deleteMessages` with only `{ sessionId, messageId }`; with an
  explicit scope it calls the new host `session.deleteMessagesScoped` with
  `{ sessionId, messageId, scope, expectedRevision? }`, which requires a
  valid `scope`. The host reads the canonical transcript, selects the
  range, and rewrites it itself. The legacy ids-only selection bounds a user
  target through the row before the next independent top-level user —
  hidden child and nested user rows and same-turn steering user rows no
  longer cut the turn short — and any other role removes only itself.
  `"turn"` drops the target's whole turn and all of its stored variants
  while keeping later independent turns; `"after"` keeps the anchor turn
  whole and drops every following row, including a different-turn orphan
  tail; `"revision"` drops only the named variant's branch and requires
  `expectedRevision` to match it (missing is `INVALID_PARAMS`-class,
  mismatch is `CONFLICT`, nothing changes). Every scope refuses the whole
  operation with `PERMISSION_DENIED` when any row it would drop carries a
  protected collaboration `session_message`, and a scoped discard of a
  running turn's row is `CONFLICT`. A host without
  `session.deleteMessagesScoped` answers the unknown method with a
  protocol error without touching data, and Electron main reports that
  failure without a fallback to the legacy range. Electron main flushes
  that session's persistence outbox before the host call and drops the
  session agent only after the host succeeds; a failed call keeps the
  outbox and the agent. The channel is local-only, so
  `guardRemoteInvocation` rejects a `remote:` session id with
  `CAPABILITY_UNAVAILABLE`. No transcript snapshot crosses IPC in either
  direction.
- `session/deleteMessageOptions({ sessionId, messageId }) -> SessionDeleteMessageOptionsResult`
  is the read-only, host-authoritative scope-availability query behind the
  transcript delete affordances. Electron main validates exactly the two
  ids (any scope field or extra key is `INVALID_ARGUMENT` with no fence or
  host call), rejects native sessions, fences that session's persistence
  outbox exactly as deletion does (without dropping it or the live agent),
  and forwards to the host `session.deleteMessageOptions`. The result is
  `{ ok, sessionId, messageId, scopes, revisionCount, activeRevision }`.
  The renderer queries only on trash click — never per rendered row — and
  opens no menu and no confirmation when the query fails (an older host
  answers unknown-method; there is no renderer-local guessing fallback).
  Availability is not a deletion guarantee: mutation-time guards on
  `session/deleteMessages` still decide. The channel is local-only like
  the deletion channel (`remote:` ids are `CAPABILITY_UNAVAILABLE`).
- `session/deleteTailFrom({ sessionId, anchorMessageId }) -> SessionDeleteTailFromResult`
  forwards to the host method of the same name and returns
  `{ ok, sessionId, deletedIds, keptCount, lastSeq }`. The host resolves the
  anchor in the canonical transcript layout, truncates the file at the
  anchor's byte offset, and deletes the tail's index rows in one transaction
  (the FTS AFTER DELETE trigger clears the trigram index), so the cost is
  independent of the surviving prefix. The host returns `NOT_FOUND` when the
  anchor is absent, `CONFLICT` when the cut crosses a compaction record, when
  the anchor is a compaction id or a source-bearing checkpoint depends on a
  deleted row, when a snapshot overlay would change a tail row, or when an
  checkpoint exists, and `PERMISSION_DENIED` for a protected collaboration
  `session_message`. Smart Stop treats any of these as a refusal and falls
  back to `session/replaceMessages`. Electron main flushes that session's
  persistence outbox and drops/disposes its agent before the host call, with
  the same `remote:` guard and no transcript payload in either direction.
- `session/rename({ id, title }) -> { ok: boolean }` trims the title and
  accepts 1–80 Unicode code points. Blank or overlong titles are rejected as
  `INVALID_PARAMS`; a successful rename changes only session metadata and does
  not alter transcript content, message count, or activity timestamps. It marks
  the title source as manual so an installed title plugin cannot replace it.
- `session/deriveTitle({ id, title }) -> { updated: boolean }` applies the
  deterministic first-prompt fallback. Host-core accepts it only while the
  stored title is still a recognized placeholder with the `default` title
  source, and it is applied only to metadata: `updated_at`, transcript content,
  and message count are unchanged. The derived title keeps that source, so an
  installed title plugin may still replace it; `session/rename` remains the
  user-owned path.
- `session/getScratchPath({ sessionId }) -> { path }` returns the session
  scratch directory `<data_dir>/scratch/<sessionId>/` without creating it.
- `session/openScratchPath({ sessionId }) -> { ok, path }` resolves that same
  directory, creates it if missing, and opens it in the system file manager.
  The renderer supplies only the session id; Main rejects a path outside the
  scratch root.
- `session/importScan -> { sessions, truncated? }`
- `session/importRun(candidates) -> { imported, skipped, failed }`
- `modelConfig/importScan -> { providers }`
- `modelConfig/importRun(candidates) -> { imported, skipped, failed }`

Import candidates carry `projectPath: string | null` and
`messageCount: number | null`. A scan reads each source file fully up to the
importer's sampled-scan threshold; larger files are sampled (head + tail) so
scanning a multi-gigabyte archive stays interactive, and their `messageCount`
is null — the import list renders an em dash for it, while imported sessions
always compute their real message count at convert time. Codex discovery also
caps traversal at 250 session files, walking `YYYY/MM/DD` paths newest-first
(path date, not `updatedAt`). Hitting that cap sets `truncated.codex` to 250
so the renderer can say the list is incomplete. Scan titles come
from the first real user message: known synthetic injections (repo
instructions, the IDE-context family such as `# Context from my IDE setup:`
or `# Browser comments:`) are skipped, while pasted markdown starting with
`#` is kept. A corrupt or out-of-range stored timestamp falls back to the
source file's mtime, never to the import moment. A successful import
refreshes both sessions and the durable Projects index.


`modelConfig/importScan` reads Claude Code, Codex, OpenCode, Pi, and CC
Switch config files from the user home directory and returns public provider drafts
(`source`, `externalId`, `name`, `baseUrl`, `apiStyle`, `modelIds`,
`hasSecret`). Secrets stay in the main-process scan cache and are written
through `providers.create` on `modelConfig/importRun`. Re-importing a
matching endpoint, API style, and credential is skipped; a different
credential at the same endpoint remains independent. OAuth tokens from those
tools are never copied. No host protocol or storage schema version bump.

A regenerate or edit-resend truncates the durable transcript before appending
its new user turn. `agent/prompt` accepts `truncateFromMessageId` — the identity
of the first message to drop — and forwards it to host-owned
`session.truncateFrom`, which resolves that identity against its own
transcript; an unresolvable id is rejected with `NOT_FOUND` rather than cutting
at a guessed position. The kept prefix never crosses the JSON-RPC pipe
(ADR 0216 / issue #211). The older `truncateBefore` count remains accepted, but it
is only correct when the caller holds the entire history: a renderer showing a
bounded window addresses different messages than the transcript does.
`agent/prompt` itself loads only a bounded `session.get` for launch
configuration.


`session/fork` is a protocol-v5 channel that creates an independent
session from the source session's current active transcript. When optional
`throughMessageId` is present, the copied snapshot ends at that message; an
unknown id returns `NOT_FOUND`. While a Desktop source has an active turn,
`throughMessageId` may select an already-completed assistant prefix containing
no messages owned by a running turn. The host validates this under its RPC lock;
whole-session and active-turn forks still return `AGENT_BUSY`. Native Pi forks
retain their existing idle/ownership guard. The source continues running when
the child is activated; the renderer never reloads history over its live tail.
Electron owns localization and supplies the user-facing branch title; the host
fallback title is reserved for non-UI callers.
The host assigns a new session id, message ids, and tool-call ids; it copies
the durable project/provider/model/mode/thinking/permission configuration but
does not copy turns, notifications, artifacts, scratch data, permission
grants, or regenerate revisions. The source session remains unchanged.
Message-scoped assistant Fork/Edit uses this option so the child receives a
new session id and therefore cannot reuse or mutate the source pi runtime or
its provider cache.

Protocol version 9 added the checkpoint Plan contract *(historical — Plan/Goal removed by D670 / ADR 0343)*: `SubmitPlan`, unique
`.pi/plan/*.md` artifact metadata, approve/reject-only responses, absolute
expiry, `plan_approvals` execution fields, shell catalog/identity fields, and
streamed stdout/stderr events. A v7 or older host, and any incompatible v8
peer, must fail the handshake so a desktop cannot display Plan while silently
losing the artifact, queue, shell, or policy boundary.
`pi-desktop/agent/compact` and `session.appendCompaction` remain part of the v9
contract. The Goal contract is additive inside v9 (**D198**): `kind` is optional
on the wire and absent means `plan`, so a peer that predates Goal keeps working
and simply never negotiates one.

Protocol version 2 adds `thinkingLevel`, `UiMessage.thinking`, and
`message_update.deltaThinking`. A v1 peer must fail the version check instead
of silently discarding these fields.

`UiMessage.error` is an optional additive field. Provider failures attach the
same normalized `AppError` carried by the lifecycle `error` event to the
assistant message before `message_end`. Error messages persist with the
transcript but are excluded from restored model context.

The context inspector consumes additive usage and timing signals. `MessageUsage`
is the provider-reported assistant usage and `responseDurationMs` is the
elapsed request duration. Generation-speed throughput crosses the same
boundary as canonical totals: provider-reported output tokens (reasoning
included as reported, never added twice) over the complete monotonic
dispatch-to-response-completion request duration, carried unversioned as
`basis: "request"` — only a valid unversioned total (integer token/sample
counts, finite positive duration) joins a rate; a missing or invalid count
or duration commits no sample, and the stopped-turn `responseOutputTokens`
display estimate never enters a throughput sample. Completed responses use
the pinned pi-ai SDK's monotonic `AssistantMessage.durationMs` for the
request span; when that value is unavailable no throughput sample is
recorded, while the sidecar stopwatch remains the fallback for
`responseDurationMs` on stopped and older streams. The inspector's
model-usage row carries the cumulative own-session provider usage (earlier
pages included, folded by physical operation identity so a re-reported
request counts once, child rows excluded), its reasoning value is the
summed subset of summed output, and its cache hit rate is
`sum(cacheRead) / sum(input + cacheRead + cacheWrite)` with `inputTokens`
excluding both cache portions; the turn total is the latest usage-bearing
parent turn's summed usage, while occupancy remains the latest request or
the rebuilt checkpoint estimate.
`providerWaitMs` measures from the model request start to the first response
event, including transport and provider-side first-response wait;
`modelStreamDurationMs` measures streamed thinking and answer content after
that event. Both are persisted as optional assistant-message metadata. Older
messages without split timing keep their prior `responseDurationMs` as the
model-duration fallback; their request-wait duration cannot be recovered. The
inspector sums top-level model timing and tool duration against elapsed session
time; nested delegate timings are excluded, and overlapping top-level tool
calls count once. `ToolTokenUsage` is a runtime estimate from the tool call
arguments and result; providers do not report per-tool allocation, so the
renderer labels these rows as estimates and never merges them into the exact
provider total. Older peers may omit all of these optional fields without
breaking the v6 handshake.

`turn_end.subagentUsage` is the settled subagent total since the previous
emitted `turn_end` of the same durable turn. Parent `message.usage` stays the
provider-reported assistant usage (D103). Electron sums parent-message usages
plus `subagentUsage` into `session.endTurn.usage`.

### getHandoffSummary (internal, ADR 0360)

- `pi-desktop/session/get-handoff-summary({ sessionId, checkpointId, generation, throughMessageId }) -> { checkpointId, generation, throughMessageId, text } | null`

Electron main forwards this read to the host's `session.getHandoffSummary`
and returns its answer unchanged; the renderer must not fabricate a
summary this read answers `null` for. The request type is
`SessionGetHandoffSummaryRequest`; the result is
`SessionHandoffSummary | null`. `null` means no validated text exists
for that exact identity — unknown session, unknown/stale checkpoint,
generation or boundary mismatch, a checkpoint in neither of the host's
validated projections (first the primary active chain
`active_compactions`, the same projection `session.getContextState`
serves, in filing order — every still-valid generation there, not only
the latest; and, only when the primary chain does not carry the
requested checkpoint, the full-live projection `session.get` serves its
marks from — `TranscriptPreimage` `live_records` →
`project_compactions`, the same membership that produced the visible
mark; both projections validate checkpoint proofs against the live
slice or the deduped raw derivation of the same durable line
(`resolve_chain_with_overlay` — a proof filed while a covered `Task`
row still read `running` survives its legitimate settlement snapshot;
structure still judged live, tampered bytes reject on both), so the
fallback is a membership guard, never an arbitrary-record read), or a
retained tail whose last message is not the framed
main-handoff injection for that generation. No retained tail, messages,
or full source cross
this channel. It is an Electron-main-internal Desktop channel only: it
is not registered for plugins or extensions, carries no plugin
allowlist entry, and no plugin host service exposes it. Additive; no
protocol version bump, no persisted-format change.

### stats

- `pi-desktop/stats/getTokenUsageHistory({ startDate?, endDate?, bucket? }) -> TokenUsageHistoryResult`

`bucket` is `day` | `week` | `month`. Omitted dates use the host default window
(53 weeks / 52 weeks / 24 months) in the host's local calendar. `week` keys use
ISO week year (`%G-W%V`). The result fills empty buckets in range. This channel
is not a Settings page; the user-facing dashboard is plugin `pi.token-insights`
(D335 / ADR 0173).

## 8. Settings / Secrets API

### settings
Non-sensitive config that can be returned to the UI:

- provider list (without secret plaintext)
- default model
- persisted `defaultCommandShell` from the host shell catalog
- persisted `largePasteThreshold` for oversized text-only composer pastes;
  host reads missing values as 600 and accepts integers from 1 through 1,000,000
- permission policy toggles
- UI preferences, including optional `AppSettings.keybindings` overrides keyed
  by the shared shortcut action ids; values are either `null` or portable
  `Mod+Shift+Key` strings and contain no platform-specific native accelerator
  strings. A missing entry uses the platform default, while `null` is an
  explicit disabled/Unbound state
- optional `AppSettings.developerMode`; absent and `false` both keep developer
  tools disabled
- optional `AppSettings.networkProxy` (`system` / `direct` / `custom` plus a
  proxy URL and bypass list). Absent means System. Custom accepts `http`,
  `https`, `socks5`, and `socks5h` URLs, including userinfo. Main applies
  Chromium `session.setProxy` (credentialed URLs through a loopback SOCKS5
  relay; issue #490) and Node env immediately; the agent sidecar is
  reconfigured without a process restart. `pi-desktop/network/testProxy`
  runs one bounded Chromium fetch through the supplied config and does not
  persist it.

`settings.set` accepts a partial settings object. Host-core merges supplied
fields into the stored app settings, so omitted fields, including
`defaultCommandShell`, are preserved. Only an incoming shell field is shell
validated; the idle Plan/configuration gate runs only when its effective shell
would change. Unrelated writes and idempotent writes of the current effective
shell remain accepted while work is active. Legacy
`planApprovalPermissionMode` is ignored and stripped from current reads and
writes; it is not exposed or recreated.

### shell

```ts
type CommandShellId =
  | "windows-powershell"
  | "windows-pwsh"
  | "cmd"
  | "git-bash"
  | "bash";

type CommandShellOption = {
  id: CommandShellId;
  label: string;
  dialect: "powershell" | "cmd" | "posix";
  available: boolean;
  isDefault: boolean;
};

type CommandShellCatalog = {
  configuredId: CommandShellId | null;
  effective: CommandShellOption | null;
  fallback: boolean;
  choices: CommandShellOption[];
};
```

Preload methods:

- `pi-desktop/commandShell/list() -> CommandShellCatalog`
- `pi-desktop/settings/set({ defaultCommandShell }) -> { ok: true }`

Settings shell writes accept only an available ID for the current platform and
reject unknown, unavailable, or wrong-platform IDs. A genuine effective shell
change is accepted only while all sessions and Plan/Goal work are idle. If a
persisted ID later becomes unavailable, the catalog selects the first available
platform shell and sets `fallback: true`; if no choice is available, Bash
returns `SHELL_NOT_FOUND`.
Each turn pins the effective ID and dialect. The runtime transports both values;
host rejects a changed pin before permission evaluation and before spawn with
`COMMAND_SHELL_CHANGED`.

### secrets
- `secrets/set(providerId, apiKey)`
- `secrets/delete(providerId)`
- `secrets/has(providerId) -> boolean`

Forbidden:
- Writing the full API key into ordinary logs
- Holding API key plaintext long-term in the renderer

### vendor accounts (OAuth, D237/D240)

Signing in with a vendor subscription is an Electron-main conversation, so it
uses IPC only — the host protocol version is unchanged. Five invoke channels
plus one event channel:

- `pi-desktop/providers/oauth/vendors() -> { vendors: OAuthVendor[] }`
- `pi-desktop/providers/oauth/start({ vendorId }) -> { loginId }`
- `pi-desktop/providers/oauth/respond({ loginId, promptId, value? })` — an
  absent `value` cancels that prompt, which aborts the flow
- `pi-desktop/providers/oauth/cancel({ loginId }) -> { ok: boolean }`
- `pi-desktop/providers/oauth/delete({ providerId }) -> { ok: true }` deletes
  one OAuth account's provider row and its scoped credential
- `pi-desktop/providers/oauth/event` streams `OAuthLoginEvent`

```ts
type OAuthLoginEvent = { loginId: string; vendorId: string } & (
  | { kind: "info"; message: string; links?: Array<{ url: string; label?: string }> }
  | { kind: "authUrl"; url: string; instructions?: string; opened: boolean }
  | { kind: "deviceCode"; userCode: string; verificationUri: string;
      intervalSeconds?: number; expiresInSeconds?: number }
  | { kind: "progress"; message: string }
  | { kind: "prompt"; request: OAuthPromptRequest }
  | { kind: "promptCancelled"; promptId: string }
  | { kind: "done"; providerId: string; accountLabel?: string }
  | { kind: "error"; message: string }
  | { kind: "cancelled" }
);
```

A flow may raise its first event before `start` has replied — OpenAI Codex
asks browser-or-device-code in the same tick the login begins — so the renderer
must subscribe to the event channel *before* it invokes `start`, hold what
arrives while `loginId` is unknown, and release the matching events in order
once the reply lands. Subscribing after the reply drops that first prompt and
the flow waits forever on a question nobody was shown.

`start` must also be called exactly once per attempt, from a user action rather
than from a React effect — StrictMode runs an effect twice on mount, and a
second attempt opens a second browser and contends for the same local callback
port. The renderer's session object keeps every event it has delivered and
replays it to a later subscriber, so a dialog may mount, unmount and mount
again without restarting anything. Main defends the same invariant from its
side: a `start` for a vendor whose attempt is still in flight cancels that
attempt and waits for it to unwind before beginning the next one.

Every flow shape — browser callback, device code, a pasted code, a vendor
choice — travels this one stream, so the renderer renders what arrived instead
of branching per vendor. `opened: false` means the browser could not be
launched and the user must copy the link. `promptCancelled` means the flow
answered a question itself (a callback that beat the paste box), so the input
must disappear on its own.

Forbidden here as well: no event carries a token, a refresh token, or an
authorization code. `accountLabel` is a display string.

## 9. Project API

- `project/open()`: system directory picker
- `project/pickFolders()`: multi-select directory picker used by the
  renderer-owned Create project dialog; returns selected absolute paths without
  changing the active workspace
- `project/clone({ url })`: pick a parent directory, `git clone` the URL into
  it, and return the cloned workspace (the renderer then activates it)
- `project/cloneCheckout({ url, parentPath })`: `git clone` a public remote
  into an explicit parent folder and return `{ path, name }` without changing
  the active workspace; the Create project dialog uses it before it creates the
  logical project group
- `project/openFolder(path)`: open a known project directory in the system file
  manager
- `project/get()`: current workspace
- `project/list()`: durable project records, including import-created entries
- `project/memory/get(path)`: read the host-owned memory for a canonical project
  path
- `project/memory/save(path, entries)`: replace that project's durable memory
  entries; the host derives a readable `content` value, caps it at 32 KiB, and
  uses it as context in the next session launch. Legacy callers may still save
  plain `content`.
- `project/set(path)`: set workspace
- `project/clear()`

Returns:

```ts
type ProjectWorkspace = {
 path: string;
 name: string;
};

type ProjectRecord = {
 id: number;
 path: string;
 name: string;
 pinned: boolean;
 createdAt: number;
 lastOpenedAt: number;
};

type ProjectMemory = {
 content: string;
 entries?: ProjectMemoryEntry[];
 updatedAt?: number;
};

type ProjectMemoryEntry = {
 id: string;
 title: string;
 content: string;
};
```

## 9a. Session worktree API (ADR 0329)

Thin forwards to the host `worktree.*` methods
(06-host-rpc-protocol §4); errors keep the host's `WORKTREE_*` code.

- `worktree/probe({ projectPath })` → whether the project can host isolated
  sessions, with the refusal code, or whether it has uncommitted changes
- `worktree/preview({ sessionId })` / `worktree/merge({ sessionId, previewToken })`
- `worktree/behind({ sessionId })` → commit count, and
  `worktree/sync({ sessionId })` — "Sync from project"; `worktree/behindAll()`
  → `{ counts: { [sessionId]: count }, statusesChanged }` for the sidebar marker
- `worktree/pendingWork({ sessionId })` — unmerged work a delete discards
- `worktree/setupLog({ sessionId })`
- `worktree/reveal({ sessionId })` — Electron Main resolves the folder with
  `worktree.location` and opens it in the OS file manager; the path is never
  returned to the renderer
- `worktree/setupCommand/get({ projectPath })` /
  `worktree/setupCommand/set({ projectPath, command })`

## 10. Tool Permission API

When a tool requires confirmation:

1. main sends `tool_permission_request`
2. UI shows a confirmation card
3. UI calls `tool/resolvePermission`

```ts
type ToolPermissionRequest = {
 requestId: string;
 sessionId: string;
 toolCallId: string;
 toolName: string;
 argsPreview: unknown;
 risk: "low" | "medium" | "high";
 reason: string;
 /** Definition name when a subagent asked (D201, ADR 0062); absent for the
  * session's own calls, together with the `Task` call that spawned it. */
 agentName?: string;
 parentToolCallId?: string;
};

type ToolPermissionResolution = {
 requestId: string;
 decision: "allow-once" | "allow-session" | "deny";
};
```

A session can hold more than one open request once it runs parallel subagents.
The renderer queues them per session and answers the oldest first; the resolution
contract is unchanged, because it was already keyed by `requestId`
(`04-ux/03-permission-ux.md` §6a).

Plan does not replace this generic permission contract. A Plan `Bash` call
uses the normal session-scoped permission flow: `ask` and `accept-edits` emit a
tool permission request, while `auto` executes without confirmation. Plan
approval is a separate state transition and always uses the `plan` methods
above.

## 11. Version Compatibility

- IPC/host contract version field: `protocolVersion: 11`
- Breaking changes must bump the version and record an ADR
- renderer and main validate the version at startup; on mismatch, prompt to upgrade/reinstall
- Protocol v4 adds notification records, channels, and the
  notification-bearing `session.endTurn` result. A v3 peer is rejected rather
  than silently losing durable completion/failure events.
- The optional viewing-session invoke and `createNotification` end-turn field
  are additive v4 behavior. Older callers omit the field and retain the
  fail-safe default of creating notifications.
- Protocol v5 adds the required `session/fork` snapshot operation. A v4 peer is
  rejected before chat becomes interactive instead of exposing a branch
  command that can only fail at invocation time (ADR 0023).
- Protocol v6 added durable context checkpoints plus the manual/lifecycle
  channels. A v5 peer is rejected because silently omitting a checkpoint can
  make the next provider request unsafe (ADR 0030).
- Protocol v9 superseded the earlier v7 Plan contract *(historical — Plan/Goal removed by D670 / ADR 0343)*. It adds `SubmitPlan`,
  exact unique artifact metadata, approve/reject-only resolution, 30-minute
  absolute expiry, `plan_approvals` execution states, shell selection and
  pinned ID/dialect, and streamed command output. A v7/v8 peer is rejected
  before the UI becomes interactive because it cannot enforce or represent this
  boundary (ADR 0053/0054). `SubmitGoal` and the optional `kind` discriminator
  ride along inside v9 and need no version bump, because an absent `kind` is
  exactly the pre-Goal behavior.

## 12. Plugin API (host UI side)

Minimal interface:

- `plugin/list`
- `plugin/loadDev(path)`
- `plugin/reload(id)` — reload a registered development plugin from its stored
  path and refresh its permission ceiling
- `plugin/installFromPath(path)`
- `plugin/enable(id)`
- `plugin/disable(id)`
- `plugin/uninstall(id)`
- `plugin/getPermissions(id)`
- `plugin/setPermission(id, permission, allowed)` (optional fine-grained)
- `plugin/setScope(id, scope)` (D192)

Returned summary:

```ts
type PluginSummary = {
 id: string
 name: string
 version: string
 enabled: boolean
 source: "installed" | "dev"
 status: "ready" | "error" | "disabled"
 errorMessage?: string
 permissions: string[]
 scope?: ActivationScope
}
```

## 12a. User MCP server API (D193)

User-owned MCP configuration is stored as one JSON file per id under
`~/.agents/servers/<id>.json` or `<project>/.agents/servers/<id>.json`.
Enablement is not written to those files; host-core stores it in the
application-local `<data>/agent-capabilities/mcp.json` state file.

- `mcp.list({ level, projectPath? })` → `{ servers: McpServerRecord[]; statuses: McpServerStatus[] }`
- `mcp.active({ projectPath? })` → the effective runtime list
- `mcp.upsert(server)` — creates or replaces the file at the requested level
- `McpServerInput.timeoutSeconds` accepts an integer from 1 through 600.
  Omitting it preserves the current value during an edit; sending `null` clears
  the override and restores the runtime default.
- `mcp.remove({ id, level, projectPath? })`
- `mcp.setEnabled({ id, enabled, level, projectPath? })`
- `mcp.setScope` remains a compatibility-shaped call; the Settings page uses
  the explicit capability level and local state instead

A project-level request without `projectPath` is invalid. `mcp.active` removes
project records from the global set by id or case-insensitive label before it
filters disabled records, so a disabled project record still shadows a global
one. The desktop-only `mcp/test` IPC action forces one connection test and
returns its status to the MCP editor.
The desktop's `mcp.list` IPC response probes previously ready remote connections
before reporting their status. If a server no longer responds, its row reports
`failed` instead of retaining a stale `ready` status; Test connection retries it. A failed settings probe does not interrupt an in-flight tool call; Test connection closes the old client before retrying.
Each user stdio MCP child starts with the resolved workspace path of the
session that uses it as its working directory. Sessions in the same workspace
share that child; sessions in different workspaces use separate children.
A projectless session uses the user's home directory. Idle cached connections
may be closed under the runtime's connection limit and are reconnected when
the session needs them again.
Stopping a session aborts its in-flight user MCP tool calls. The client sends
`notifications/cancelled` for each active request without closing a connection
used by other sessions; a completed or canceled tool call is never replayed.
Cancellation stops the local wait, while a server may ignore the notification
and finish an already started side effect. A request that times out is
cancelled the same way, with reason `timeout`; `initialize` is never cancelled.

Desktop-only channels scan configuration written by other agent tools on the
same machine — Claude Desktop (`claude_desktop_config.json` on macOS, Windows
and Linux), Claude Code (`~/.claude.json` and `~/.claude/settings.json` merged),
Cursor global and per-project `mcp.json`, Codex (`~/.codex/config.toml`
`[mcp_servers.*]`), opencode (`~/.config/opencode/opencode.json` `mcp` map) —
so the user can review and batch-import into this app's MCP list. ChatGPT
desktop is listed as a placeholder because it has no public configuration path
yet.

- `pi-desktop/mcp/importScan` — `{ projectPath? }` →
  `{ candidates: ExternalMcpCandidate[], sources: ExternalMcpSourceReport[] }`.
  Missing files, ENOENT and parse errors surface on `sources[].error`; one bad
  source never fails the scan. Per-source de-duplication keeps the cross-source
  copies so the user can pick which install to import.
- `pi-desktop/mcp/importRun` — `{ items: ExternalMcpImportItem[] }` →
  `{ imported, skipped, failed }`. Main calls `mcp.upsert` once per item,
  omitting `disabled` from the server payload and following up with
  `mcp.setEnabled({ enabled: false })` when the source marked the server
  disabled. One failure never blocks the rest; conflicts land in `skipped`
  and every other error lands in `failed`.

```ts
type McpServerStatus = {
 serverId: string
 state: "idle" | "connecting" | "ready" | "failed"
 toolCount: number
 toolNames?: string[]
 message?: string
 updatedAt: number
}
```

Tools reach the agent as `mcp_<serverId>_<toolName>`, disjoint from the plugin
bridge's `plugin_` namespace (D015).

## 12b. User skill API (D194)

User skills are Markdown documents scanned from `~/.agents/skills` and
`<project>/.agents/skills`. Both direct Markdown files and the conventional
`<skill>/SKILL.md` shape are accepted. Enablement is stored in
`<data>/agent-capabilities/skills.json`, never in the document. Catalog ids
are ASCII slugs: the frontmatter `name` when it slugifies, otherwise the
skill directory name for `SKILL.md` (not a staging folder such as
`Downloads`), otherwise a stable `skill-<hash>` so a non-ASCII title is still
listed. Folded YAML `description: >` / `|` blocks flatten into the catalog
one-liner.

- `skills.list({ level, projectPath? })` → `{ skills: UserSkillRecord[] }`
- `skills.active({ projectPath? })` → the effective runtime list
- `skills.create(skill)`
- `skills.import({ path, level, projectPath?, shape?, mode?, id?, name?, description? })`
  — imports one Markdown skill. `shape` is `"file"` (default when `path` is a
  regular file) or `"dir"` (Anthropic-style `<name>/SKILL.md` plus resources).
  `mode` is `"copy"` (default, byte-for-byte replica so a moved or deleted
  source cannot break the skill) or `"link"` (symlink so external edits appear
  on the next scan; `SKILL_INVALID` if the OS or file system refuses a symlink).
- `skills.update({ id, ...skill })`
- `skills.read({ id, level?, projectPath? })` → `{ skill, body }`
- `skills.remove({ id, level?, projectPath? })`
- `skills.setEnabled({ id, enabled, level, projectPath? })`
- `skills.resetEnabled({ id, level: "global", projectPath })` → `{ skill }` —
   drops one project's stored toggle override for a global skill, restoring
   inheritance of the global default. The global default and other projects are
   untouched; a missing skill resolves to `{ skill: null }`.
- `skills.disabledBuiltins()` → `{ disabled: string[] }`
- `skills.setBuiltinEnabled({ id, enabled })` → `{ id, enabled }`

 When a global skill is listed with a project context, each record also carries
 `enabledSource` (`"inherited"` when the row follows the global default,
 `"override"` when the project stores its own value) and `globalEnabled` (the
 global default). Override state is determined by stored-override presence,
 never by comparing `enabled` against the global default. Both fields are
 absent on project-level rows and on global rows listed without a project.

Built-in skill activation is global and defaults to enabled. Host stores only
disabled IDs in `<data>/agent-capabilities/skill-builtins.json`, separately
from the scanned user-skill state. Renderer IPC lists bundled entries with
their effective enabled state and sets one entry's global state. The
corresponding Desktop channels are `pi-desktop/skill/builtin/list` and
`pi-desktop/skill/builtin/setEnabled`.

The list contains frontmatter-derived `name` and `description`, not the body.
Only the description enters the prompt, and the body is fetched when the model
invokes `Skill` (D174). A missing file is removed from the list and its local
state is pruned during the next scan.

The desktop `pi-desktop/skill/import` channel keeps the file picker
single-select and returns `{ skill }` for that path. With
`sourceKind: "dir"`, it lets the user select multiple directories and returns
`{ imported: UserSkillRecord[], failed: { path, error }[] }`. Cancellation
returns `{ canceled: true }` for either picker. Main calls `skills.import`
separately for each selected directory so one error cannot roll back the
others. After a successful folder import, Main stores the parent of the
last successfully imported source folder in machine-local app data. The next
directory picker opens there while that parent still exists. Cancellation and
all-failed batches do not replace this preference.

Desktop-only channels scan skill folders written by other agent tools on this
machine — `~/.claude/skills/`, `<project>/.claude/skills/`, and the app's own
`~/.agents/skills/` (or `PI_DESKTOP_AGENTS_DIR/skills/`) plus its project
equivalent — so the user can review candidates and batch-import them. Both the
single-file (`<id>.md`) and Anthropic-style directory (`<name>/SKILL.md`)
shapes are detected.

- `pi-desktop/skill/importScan` — `{ projectPath? }` →
  `{ candidates: ExternalSkillCandidate[], sources: ExternalSkillSourceReport[] }`.
  Missing directories and read errors surface on `sources[].error`; one failing
  source never aborts the scan. Candidates from `~/.agents/skills/` carry an
  "already in current registry" warning so the UI can filter or highlight them.
- `pi-desktop/skill/importRun` — `{ level, projectPath?, mode?, items }` →
  `{ imported, skipped, failed }`. Main calls `skills.import` once per item,
  passing `path = shape==="dir" ? rootDir : sourcePath` and forwarding `mode`
  and per-item `id`/`name`/`description`. A conflict lands in `skipped` and
  every other error lands in `failed`; one failure never blocks the rest. Batch
  import is still bounded by `MAX_SKILLS` (128 per level).

Desktop-only skill market channels (not host RPC) live on Electron IPC:

- `pi-desktop/skill/market/search` — `{ query, sources[] }` →
  `{ entries, failedSources, failureKinds, failureDetails }`. Main aggregates
  builtin-safe catalog JSON and GitHub repo SKILL.md scans. Source URLs must pass
  the public-HTTPS policy (ADR 0243). One failing source is dropped; the rest
  still return. `failureKinds` maps each name in `failedSources` to `policy`
  (the guard judged the target's own non-public address and refused it),
  `fake-ip` (it judged a fake-IP placeholder the local proxy invented for the
  name — Clash's `198.18.0.0/15`; it remains refused on a direct or unreadable
  route by default, while the explicit `allowFakeIp` setting may permit only
  the benchmark placeholder for a transparent router/TUN deployment),
  `unresolved` (the local DNS lookup returned no answer, so no address was
  judged), or `network`.
  `unresolved` (the local DNS lookup returned no answer, so no address was
  judged), or `network`.
  `failureDetails` carries the same keys with the host that actually failed, the
  address it resolved to, the guard's own `reason`, that address's class, and the
  route the guard judged it on (`proxied`, `direct`, or `unknown` when the
  transport reported no readable route, ADR 0272), which is what lets the panel
  name *what* was refused — "your proxy answered github.com with 198.18.0.1" —
  instead of only which source went quiet. A judged refusal and a fake-IP refusal
  both surface as `NETWORK_POLICY_BLOCKED` (both are refusals the guard decided),
  and an unanswered resolver as `NETWORK_RESOLVE_FAILED` (spec 08 §3.1); the
  install sheet classifies a failed preview on those codes together with the
  structured `reason`.
- `pi-desktop/skill/market/fetch` — `{ entry }` → `{ name?, description?, body, resources? }`.
  Main fetches the document over the same policy, splits frontmatter, and may
  attach sibling `.md` files from a jsDelivr listing. The renderer installs
  through existing `skills.create`. That policy is the main-process
  public-network client: syntactic URL guard, DNS classification, per-hop
  redirect revalidation, and bounded responses — the renderer never reaches
  the network directly. Catalog ids are sanitized to host
  `valid_capability_id` (`[a-z0-9][a-z0-9-]{0,63}`).

Desktop-only MCP market channels (not host RPC) live on Electron IPC:

- `pi-desktop/mcp/market/search` — `{ query?, sources[], more? }` →
  `{ entries, failedSources, exhausted }`. Main validates source URLs and asks
  the Electron session for the route on every hop. Fully proxied hops use the
  session transport; direct and unknown hops pin the resolved public address by
  default, with explicit `allowFakeIp` limited to benchmark placeholders.
  Redirects stay bounded HTTPS, browse/search cursors are retained, and one
  failed source does not discard successful sources; responses and caches are bounded.

### MCP OAuth (ADR 0283)

Browser-based OAuth 2.1 authentication for HTTP MCP servers is handled in the Electron main process via non-blocking IPC invocations and an event stream:

Discovery preserves authorization-server issuer paths, trying OAuth path insertion,
OIDC path insertion, then OIDC path appending (root issuers use the two root URLs).
The authorization request uses the initial 401 Bearer challenge's `scope`, otherwise
all valid protected-resource `scopes_supported` entries, otherwise omits `scope`.
Authorization-server scope catalogs do not add or select requested permissions.

- `pi-desktop/mcp/oauth/start({ id, level?, projectPath? }) -> { ok: true, loginId }`
  Initiates OAuth metadata discovery and PKCE authorization code flow. Returns immediately; user browser navigation and callback exchange proceed asynchronously in the background.
- `pi-desktop/mcp/oauth/cancel({ loginId?, id? }) -> { ok: boolean }`
  Aborts an in-flight authorization attempt, tears down the local loopback HTTP server, and cancels pending timers.
- `pi-desktop/mcp/oauth/event` streams `McpOAuthLoginEvent` to the renderer:

```ts
type McpOAuthLoginEvent = {
  loginId: string;
  serverId: string;
} & (
  | { kind: "authUrl"; url: string; instructions?: string; opened: boolean }
  | { kind: "progress"; message: string }
  | { kind: "done"; status: McpServerStatus }
  | { kind: "error"; message: string }
  | { kind: "cancelled" }
);
```

#### Status and Token Storage
- `McpServerStatus` includes:
  - `hasOauth: boolean` — whether the server has an encrypted OAuth secret stored in host-core (`secret:mcp:<serverId>:oauth`).
  - `authRequired: boolean` — flags that a connection attempt or `tools/call` returned HTTP 401 Unauthorized and user re-authentication is required.
- OAuth tokens (`accessToken`, `refreshToken`, `expiresAt`, `resource`, `clientId`, `redirectUris`) are persisted exclusively in host-core encrypted secrets under `secret:mcp:<serverId>:oauth` and never exposed to the renderer. Authorization-server endpoints must be HTTPS (loopback HTTP is the only exception). Token-endpoint error bodies stay in main-process logs and are not copied into renderer events.

## 12c. Agent definition API (ADR 0354)

One unified agent surface over the primary-catalog seam replaces the
former separate primary-agent and subagent surfaces. Definitions are
Markdown documents under `~/.agents/agents/` (global) and
`<project>/.agents/agents/` (project), shadowing by stable declared `id`;
the builtins are `default` and `general`. The organization is a separate
global document at `~/.agents/organization.json`
(`AgentOrganization { parents: Record<childId, parentId> }`, strict
single-parent forest; dangling references are legal, self-parentage and
cycles are rejected at registration). Enablement follows the primary
provenance (`scope`, `projectPath`, `source`, `enabled`, `enabledSource`,
`globalEnabled`).

IPC invoke channels (`pi-desktop/agent/...`): `catalog`, `list`, `read`,
`create`, `update`, `remove`, `setEnabled`, `resetEnabled`, `transfer`,
`reveal`, `organization/get`, `organization/set`. `reveal` takes
`{ id } & AgentTarget` (the read/target shape) and returns `{ ok }`;
Electron resolves the file from the authoritative `agents.read` source and
checks the path before `showItemInFolder` — there is no `agents.*` reveal RPC
and the renderer never sends a path. Event: `agent/event/changed`
carrying `AgentDefinitionChangeEvent { kind: "definition" | "organization" }`.

Host RPC (`agents.*`), with typed params/results in
`packages/shared/src/agent-definition.ts`:

- `agents.list` → `{ agents: AgentDefinition[] }`
- `agents.catalog` → `{ agents, organization, diagnostics }`
- `agents.read` → `{ agent, body }`
- `agents.create` / `agents.update` / `agents.setEnabled` /
  `agents.resetEnabled` / `agents.transfer` → `{ agent }`
- `agents.remove` → `{ ok }`
- `agents.organization.get` / `agents.organization.set` → `{ organization }`

Contract rules:

- `id` is a stable machine identifier (primary grammar, ≤64 chars);
  `name` is display text only and is never an address. Identity is
  declared, never derived from a file name or display name.
- `tools` is `"*"` (every applicable ordinary tool the environment
  offers), an explicit ordinary-tool list, or `[]`. It never selects
  delegation or position-exclusive tools, and there is no `inherit`
  token. Definitions declare no permission, delegation opt-in, or depth.
- `model` is the object pin `{ providerId, modelId }`; on create/update a
  `null` model preference clears it. A session's explicit user choice
  outranks the launched agent's pin (`modelSelectionSource: "user"` —
  see §Sessions); a delegation's own `Task` pin is independent.
- Scope addressing follows the primary seam: reads/writes/deletes name
  their scope and project path; updates cannot retarget a same-id
  definition at the other scope; a caller-supplied file path is never
  written.

## 12d. Capability level and local activation

Skills and MCP management calls use:

```ts
type AgentCapabilityQuery = {
 level: "global" | "project"
 projectPath?: string
}
```

Global records default to enabled and may have a per-project override. Project
records have state for their owning project. The host prunes state for deleted
files while scanning; deleting a global file removes all of its project
overrides. These records are independent from plugin `ActivationScope`.

## 13. Command Palette API

- `commandPalette/search(query)`
- `commandPalette/execute(commandId)`

Command sources:
- Built-in commands
- Plugin contributes.commands

## 13a. Work Panel APIs

Work panel channels are Electron-main implementations. User-driven workspace
operations resolve the visible root from `workspace.get` and fail closed
without one. Agent-driven BrowserPreview resolves the owning conversation
through `session.get`, allowing its project-group folders (or its isolated
worktree) and its own `<data_dir>/scratch/<sessionId>` directory. A temporary
conversation needs no workspace to preview its generated HTML. A missing
session fails explicitly; a background preview never inherits the visible
session's roots. BrowserPreview validates realpath containment before emitting
the absolute path to the existing resource-tab owner. Chat links to other
sessions' scratch files and attachments retain the read-only file surface.
This does not restrict the Browser's explicit absolute-path / `file:` address
entry or local-page navigation, which follow its existing local-file policy.

### workspace

- `workspace/diff()` → `WorkspaceDiff { repo, clean, files: DiffFile[], truncated? }`.
  This legacy diagnostics channel may inspect the current working tree, but it
  is not the Review source of truth. The Review UI reads message-owned review
  records from transcript tool results instead, so a commit cannot erase a
  recorded change. `DiffFile` keeps its required numeric `additions`/`deletions`
  for consumers written before the additive `countsKnown` field: absent means
  the host predates the field (its counts were always computed except for binary
  content), `false` means the numbers are compatibility placeholders only —
  an output, display, or time limit cut the patch, or the comparison failed —
  and `binary` stays unknown in either case. `knownDiffLineCounts` in
  `packages/shared` is the one reader helper, so no consumer presents an unknown
  count as zero.
  A root outside a repository is a known answer only when Git itself says so:
  exit code 128, empty stdout, `not a git repository` in the C-locale stderr,
  and no `.git` marker in the root. That answer is `repo: false, clean: true`.
  Every other probe refusal — dubious ownership, a corrupt `HEAD`, an
  unreadable `.git`, or a non-zero exit without that diagnostic — leaves the
  comparison unknown and reports `repo: false, clean: false, reason:
  "unreadable"` without echoing Git's stderr. A probe or status cut by the
  request deadline reports `reason: "requestBudgetExceeded"`.
- `workspace/review/rollback({sessionId, snapshotId})` →
  `ReviewRollbackResult`. The host verifies the current post-tool hash before
  restoring the snapshot; it returns `rolledBack`, `alreadyRolledBack`,
  `conflict`, or `unavailable` and never overwrites a conflicting later edit.
- `workspace/review/files({sessionId})` → `ReviewFileChangeResult { files:
  ReviewFileChange[], truncated?, unreadableRecords? }`. The host, not the
  renderer, owns the changed-file set: it scans the session's own
  `review-changes/<sessionId>/` records, so a file whose only edit happened
  before the renderer's visible message window is still listed, and a record
  whose display payload was trimmed by the transcript reader still contributes.
  Each row compares the bytes of that file's oldest recorded snapshot with the
  working tree now; a file whose current bytes still match its recorded
  baseline is omitted, so the list is the net change and not a change log.
  A row is identified by `root` and `path` together: `root` is the workspace
  root the path is relative to, so two project-group folders that hold the same
  relative name stay separate rows and never share a baseline. Records written
  before the root was stored resolve only when the session has exactly one
  root; otherwise the row reports `workspaceUnavailable` instead of guessing.
  `additions`/`deletions` are absent whenever the host could not count the
  change; `truncated` plus `reason` (`fileTooLarge`, `diffTooComplex`,
  `diffTooLarge`, `baselineUnavailable`, `unreadable`, `workspaceUnavailable`,
  `requestBudgetExceeded`) say why, and an unknown count is never serialized as
  zero. Comparison work is bounded per file and per request: one side may hold
  at most 16 MiB and 500,000 lines, one file compares for at most 200 ms, and
  one request shares 1 s, 64 MiB of input bytes and 2,000,000 input lines,
  charged once per admitted file (ADR 0339). A row the request's ledger cannot
  afford reports `requestBudgetExceeded`; a row over its own clipped deadline
  reports `diffTooComplex`; either way counts stay absent. `truncated` also
  marks an answer the host bounded (row cap, aggregate
  comparison work, aggregate hunk text), and `unreadableRecords` counts records
  under the session that could not be read at all — a non-zero value makes every
  row non-reversible because an earlier edit of that file may be the missing one.
- `workspace/review/rollbackFile({sessionId, root?, path})` →
  `ReviewFileRollbackResult { status, root?, path, rolledBack: [{snapshotId,
  messageId}] }`. Restores that file's oldest recorded bytes after verifying the
  current content still matches the latest recorded active post-tool hash for the
  file; `root` names which folder the row belongs to and is required whenever the
  session has more than one root. The host refuses (`unavailable`) when the
  record's root is not one of the session's current roots, when the name is
  ambiguous, or when any record under the session is unreadable. `conflict` means
  the file changed outside the recorded operations and nothing is written. Every
  active snapshot of the file is marked rolled back and returned so the caller
  can mirror the state onto its messages.
- Both review channels resolve the session's roots the same way a tool call does
  (primary project/worktree root plus the other roots of the same project group),
  hold the host state lock only while reading session identity, roots, and the
  data directory, and run the bounded comparison on a blocking worker so no other
  RPC waits for it. Workspace containment is re-checked on every read and write;
  a record claiming another session, or naming a path that escapes its root, is
  never resolved.

### browser (D100, D333)

Chrome and agent CDP live in bundled plugin `pi.browser` over `pi.browser.*`.
Renderer IPC kept for the Plan-safe preview facade and URL fallback:

- `browser/openExternal({url?})` — allowlisted http(s)/mailto, or the current
  guest URL when omitted
- Renderer plugin-view open/close requests may carry `sessionId`, `tabId`, and
  `pageId`. Open with a `pageId` binds that exact live page — it creates no page
  and navigates nothing; without one, open binds the resource tab after checking
  the plugin contribution and scope. Close with a `pageId` releases only that
  page; otherwise it releases that tab's retained page (or the session's pages
  when no tab id is supplied). The shared plugin chrome is not closed with a
  sibling page.
- Live-page management, renderer-only; the plugin SDK surface is unchanged:
  `browser/listPages()` → `{pages: BrowserPageInfo[], revision}` authoritative
  snapshot, `browser/setPageMuted({pageId, muted})` stores and applies the
  choice, `browser/closePage({pageId})` releases it. There is no separate
  "view page" invoke: a user View opens the plugin view with `pageId`, and
  that is the one binding path. Every handler addresses the opaque host page
  identity and accepts no session id, so a renderer action cannot select
  another conversation's presentation. Reads (`listPages`, `getState`,
  snapshot/evaluate) never create a page. `pageId` is the host's stable page
  key; `createdBy` separates automatic pages (muted before their first
  navigation) from explicit browser tabs, which keep the existing audio default.
  `revision` is the host's monotonic generation of the set; a renderer applies
  a snapshot only when it is at least as new as the one it already shows, so an
  older read can never revive a released page.
- Page-bound panel tabs follow the snapshot: an explicit Close removes the tab
  from every conversation's retained panel context, while a page that vanished
  with its plugin (crash, reload, unload) keeps its tab and drops only the
  runtime `pageId`, recovering through the ordinary tab restore path. A page is
  never recreated by either path.
- event: `browser/event/state {url, title, isLoading, canGoBack, canGoForward, loadError?, sessionId?, tabId?}`
  (also pushed to plugin views as `browser:state`)
- event: `browser/event/pages {pages, revision}` — the whole live set, pushed
  whenever a page is created, navigated, muted, starts/stops audio, or is
  released. The renderer replaces its mirror with it; it never derives a list
  of its own.
- agent preview event: `browser/event/preview {sessionId, path?, url?}`.
  Electron Main validates a workspace `path` inside that session's project,
  asks the renderer to create a Browser resource tab before navigation, with
  `location` in the matching
  runtime panel context. Navigation of a background session does not steal the
  visible guest.

### fs (read-only)

- `fs/list({path})` → entries sorted dirs-first; ignores `.git`,
  `node_modules`, and the default ignore subset of
  [15-workspace-ignore-rules](15-workspace-ignore-rules.md)
- `fs/read({path, mimeType?})` → text (≤512KB) / image data URL (≤5MB) /
  binary / tooLarge. Relative paths resolve inside the workspace root;
  `attachments/<sha256>` blobs and absolute paths already inside the
  workspace, `<data_dir>/scratch/`, or `<data_dir>/attachments/` are also
  accepted after a realpath check (D334 / ADR 0172), as is an absolute path in
  another folder of the same project group (ADR 0249 §5, ADR 0263). A known
  image extension wins over `mimeType`; extension-less blobs accept only the
  image MIME allowlist. Traversal, `~`, and other escapes are rejected
  (`INVALID_ARGUMENT`).
- `fs/readImageDataUrl({ref, mimeType?})` → `FsImageDataUrlResult`
  (`image` with `dataUrl`, or `missing` / `notImage` / `tooLarge`). Same
  containment as `fs/read`. Never returns non-image bytes. Renderer-only;
  not a plugin host API.
- `fs/reveal({path})` → reveal in Finder. Same containment as `fs/read`.
- `fs/open({path, mimeType?})` → open an existing regular file with the OS
  default application. It uses the same realpath containment as `fs/read`,
  including rejection of symlink escapes. For a content-addressed
  `attachments/<sha256>` blob declared as `video/mp4`, the host creates a
  `.mp4` symlink inside its private app-data directory before the OS handoff,
  so the extensionless blob has a media association without copying its bytes.
- `fs/saveCopy({path, sessionId?})` → `{ok, saved}`. Opens the OS save dialog for a user-picked destination and copies the file's bytes there; nothing is executed. Same realpath containment as `fs/read`, plus a regular-file check. A remote session may only save a locally stored file, otherwise `INVALID_ARGUMENT`; remote saves never touch `shell.openPath`. Renderer-only; not a plugin host API.
- `fs/readUserLink({path, mimeType?, sessionId?})` → text (≤512KB) / image data URL (≤5MB) /
  binary / tooLarge (ADR 0342). Opens the one absolute local file the user clicked in chat, even outside
  every containment root: the click itself is the authorization, so there is no confirmation and no
  content or sensitive-path screening. Main-window-only (`handleWithEvent` + `assertMainWindowSender`);
  plugin panel webContents calls fail the sender check, and agents, plugins, and reference completion can
  never reach these channels. Remote-owned sessions reject (`INVALID_ARGUMENT`) with no local-filesystem
  fallback. The path must be a local absolute path (POSIX `/…`, Windows drive/UNC); directories, FIFOs,
  sockets, devices, and other non-regular files are refused (`INVALID_ARGUMENT`) through an open-fd
  `fstat` after `realpath`, and a path naming nothing reports `NOT_FOUND`. Classification and caps match
  `fs/read` — resource bounds, not content filtering. Renderer-only; not a plugin host API.
- `fs/saveCopyUserLink({path, sessionId?})` → `{ok, saved}`. Save-a-copy for a user-clicked absolute file:
  re-validates the source through the same realpath-plus-regular-file gate as the read path, shows the OS
  save dialog, and copies bytes main-side; renderer-supplied bytes are never trusted. Same
  main-window-only and remote gates as `fs/readUserLink`.
- `fs/resolveRef({ref, sessionId?})` → `FsChatRefResolveResult`
  (for isolated sessions, lookup and file reads use `worktree.location` rather
  than the parent project checkout)
  (`{ match: FsChatRefMatch | null, reason?: "outside-allowed-roots" }`, the match naming the answering `root`
  (`workspace` / `scratch` / `attachments`), the `relativePath` relative to that
  root, optional `sessionScratch: true` for the current session's own scratch
  (not the wider read-only scratch containment store), the absolute
  `absolutePath`, `matchedBy` (`exact-relative` /
  `exact-absolute` / `path-suffix` / `basename`), and — for a `workspace` match
  — `projectRoot` (`{ path, name, primary }`), which names the project folder
  that answered); `sessionId` selects the
  session whose scratch store is searched. Completes a file reference the agent
  printed in chat, because the renderer cannot see the session's own scratch
  store: an absolute reference only matches that exact file inside a known
  root, and an `attachments/<sha256>` blob resolves against the
  attachment store directly; otherwise the roots are searched in priority order
  — the open project first, the session's own scratch store
  (`<data_dir>/scratch/<sessionId>/`, ADR 0124) second, the attachment store
  last — and the first root that answers wins. The project is the folder group
  behind the open workspace (ADR 0249): its primary folder answers before its
  other folders, which are then searched in the group's own order (ADR 0263),
  so a shorthand resolves in a sibling folder as readily as in the primary one,
  and the match names the folder that answered. Inside one root an exact path
  beats a shorthand; among shorthands the longest matching tail wins, then the
  shallowest path. Relative and indexed candidates must resolve to regular files
  whose real paths remain inside their answering root; an exact path through an
  escaping or dangling link cannot fall back to a same-name indexed file. The
  files-panel ignore set applies. An absolute reference may also name a store
  the app reads without searching it: the whole scratch store
  (`<data_dir>/scratch/`) holds every session's files — a generated image is
  clicked from whatever conversation is open — and the read guards (`fs/read`,
  `fs/open`, the image reader) already accept it, so such a path completes
  instead of reporting a restriction. A shorthand never completes from that
  wider store; it still searches the session's own one. A reference that matches
  nothing returns `match: null`; an absolute path outside every allowed root
  also returns `reason: "outside-allowed-roots"`, without trying a same-name
  file inside a root. Resolving never opens anything (ADR 0262). An absolute local path that lands on
  `outside-allowed-roots` is routed renderer-side to `fs/readUserLink` (user-link mode) instead of reporting
  the restriction; missing, relative, and shorthand tokens never become user links (ADR 0342).
- `fs/list` stays workspace-only; traversal outside is rejected
  (`INVALID_ARGUMENT`).

## 13b. Desktop Menu and Window APIs

The preload exposes a synchronous, read-only `platform: NodeJS.Platform`
value so the renderer chooses native macOS chrome or menu-free Windows/Linux
frameless chrome before first paint.

Main-to-renderer application commands use one allowlisted event:

```ts
type AppMenuCommand =
  | "newTask" | "openProject" | "openSettings"
  | "openCommandPalette" | "toggleSidebar"
  | "openHelp" | "openLogs" | "checkForUpdates";

event: menu/event/command { command: AppMenuCommand }

menu/rendererReady() -> { ready: true }
```

The renderer subscribes to `menu/event/command` before invoking
`menu/rendererReady`. Main waits for that acknowledgement when a native menu
command creates or reloads a window, so startup timing cannot drop the first
command.

Renderer-owned Windows/Linux keyboard shortcuts execute zoom and fullscreen
operations through `menu/nativeAction`. The retained compatibility surface
also supports editing and window operations. Its request is restricted to the
exported `NATIVE_MENU_ACTIONS` tuple; unknown values fail rather than becoming
a generic main-process command surface:

```ts
type NativeMenuAction =
  | "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll"
  | "reload" | "zoomIn" | "zoomOut" | "resetZoom"
  | "toggleFullScreen" | "minimize" | "toggleMaximize" | "close"
  | "restoreMainWindow" | "toggleMainWindow";

menu/nativeAction({ action: NativeMenuAction })
  -> { maximized: boolean; fullScreen: boolean }
```

Developer tools use a dedicated Main-owned gate rather than a generic native
menu action:

```ts
devtools/toggle({ open?: boolean }) -> { open: boolean }
```

Main rejects the request while `AppSettings.developerMode` is not `true` or no
live window exists. The same stored flag gates F12 on all platforms,
Ctrl+Shift+I on Windows/Linux, and the macOS View-menu role. Disabling the flag
closes an already-open developer-tools window.

`window/control` accepts the exported `WINDOW_CONTROL_ACTIONS` tuple:

```ts
type WindowControlAction =
  | "getState" | "minimize" | "toggleMaximize" | "close";

window/control({ action: WindowControlAction })
  -> { maximized: boolean }
```

On Windows/Linux, `minimize` performs the native OS minimize transition so
the window remains represented in the taskbar and can be restored there. A
Windows/Linux close still follows the persisted close-behavior choice below;
it is the close path, not minimize, that can hide the window to the tray.
macOS keeps its native Dock minimize behavior (no menu-bar tray).

Windows/Linux close behavior (D230, ADR 0090) is read and written through
two additive Main-owned channels. `closeBehavior/get` returns the persisted
preference and whether the platform supports it (macOS keeps the native
Dock lifecycle and reports `supported: false`); `closeBehavior/set`
accepts a settable `CloseBehavior` (`tray` or `quit`) and persists it:

```ts
type CloseBehavior = "ask" | "tray" | "quit";

window/closeBehavior/get -> { behavior: CloseBehavior; supported: boolean }
window/closeBehavior/set({ behavior: "tray" | "quit" })
  -> { behavior: "tray" | "quit" }
```

`ask` is the transient unset state reported by `get`; it is never settable
— the first close prompts once, and once a choice exists it can be switched
but not reverted to prompting. `ask` and unknown values fail with
`INVALID_ARGUMENT` rather than being coerced, and `set` fails the same way on
macOS, where there is no close behavior to configure. Setting a behavior does
not touch the tray icon: D216 (ADR 0078) creates one at startup on every
platform, and minimize-to-tray needs it whichever close behavior is stored.

Maximize/unmaximize changes also emit
`window/event/maximized`. Unknown actions fail. These window-control channels
remain Electron-only and do not change the host RPC protocol version.
The preload exposes no arbitrary BrowserWindow bounds or resize channel.
Windows retains Electron's native frameless edge/corner hit testing with
`thickFrame: false`; the renderer does not submit window geometry.
The Windows borderless fullscreen fallback is tracked in Main because Electron
reports `isFullScreen() === false` while it uses display bounds for that mode;
the window-control state and fullscreen event use the tracked value.
`window/setBackgroundColor` remains Electron-local and main-renderer-only. Its
optional `cornerRadius` is an integer from 0 to 24 DIP; omission restores the
Windows main-window default of 12 DIP, matching the global `--radius-md` token.
On Windows build 22000 and later, Main maps radius 0 to the native square
preference and every positive radius to the DWM system-rounded preference;
maximized/fullscreen states request square corners. Windows chooses the actual
positive radius. The top-level surface stays opaque, and an alpha background is
flattened over the built-in background for the resolved theme. Earlier Windows
builds retain the existing `contentView` clip and native shape behavior. Linux
keeps the native window background, and macOS keeps its existing vibrancy
behavior. The internal Main-to-Host Core DWM call checks that the HWND belongs
to the Electron process; it is not exposed through preload, renderer IPC, or the
plugin API. This does not alter the `window/setBackgroundColor` request or
response and remains pending Windows native qualification.
Malformed values fail with `INVALID_ARGUMENT` before changing the background.
Plugin panel chrome uses a separate Electron-local
`pi-plugin-panel-window-control` channel with the same four semantic actions,
but the handler resolves the target strictly from the sender's live panel
window. The preload consumes this channel internally for its closed-Shadow-DOM
titlebar; it is not added to `window.pluginBridge` or the shared host protocol.
The work-panel geometry seam is retained for Electron compatibility, but the
panel is renderer-owned and never changes native window bounds (ADR 0151):

```ts
window/setWorkPanelReservation({ width: 0 | number })
  -> { requested: number; reserved: number }
```

`width` must be a finite integer JSON number equal to `0` or inside the
inclusive `244..720` range. Strings, booleans, null, fractional values, and
other malformed payloads fail with `INVALID_ARGUMENT` rather than being
coerced. The internal dock normalizes every valid request to zero and returns
`{ requested: 0, reserved: 0 }`; positive values are accepted only as a
backwards-compatible no-op. Repeating a request never changes native bounds.

The legacy chat-width/event shapes remain Electron-local compatibility surfaces,
but the visible internal dock does not call them or use them to resize the
window:

```ts
window/setWorkPanelChatWidth({ width: number })
  -> { requested: number; applied: number }

window/event/workPanelResize
  -> { phase: "preview" | "commit"; panelWidth: number }
```

`window/setWorkPanelChatWidth` and `window/event/workPanelResize` remain
available only to older Electron callers. The current renderer divider changes
the persisted `244..720px` panel width locally, and native window edges resize
the fixed application window without changing that panel target. The native
Browser view continues to follow the renderer-measured panel rectangle.
Window bounds persistence and display reconciliation therefore operate on the
ordinary application bounds; there is no panel-specific width or x-offset
reservation, and background artifacts cannot change visible window geometry.

### Tray session shortcuts (ADR tray-session-shortcuts)

- `pi-desktop/tray/setSessionPreferences({ sessionMeta, archivedProjectPaths, sort })`
  returns `{ ok: true }`. `sessionMeta` maps IDs to optional boolean `pinned`
  and `archived` flags plus a non-negative safe integer `order`. `sort` is
  `recent`, `created`, `oldest`, `name`, or `manual`; the renderer mirrors the
  sidebar's effective sort. Main validates the payload, strips unrelated
  metadata, and rejects senders other than the current main window. The setter
  is excluded from the local MCP catalog and persists nothing.
- Main emits `pi-desktop/tray/event/sessionActivated { sessionId: string | null }`
  after restoring/focusing the window, waiting for post-bootstrap
  `menu/rendererReady`, and checking that the session still exists and is not
  archived. Renderer enters normal session selection, including cross-project
  navigation and unread acknowledgement. A null ID closes search, returns to
  the conversation page, and expands the sidebar for View more. Merely opening
  the menu is read-only.
- Main reads existing Host session/inbox APIs, observes root runtime events and
  successful session/inbox mutations, and combines them with the ephemeral
  organization copy. No host protocol or storage schema changes.

## 13c. Composer input APIs (D123/D124/D197, ADR 0024/0059)

Electron-only channels backing composer autocomplete and file references.
`composer/commands` and `fs/index` are read-only and fail soft;
`composer/pickFiles` opens the unified native picker used by the Composer and
returns a one-shot token; the legacy `composer/pickPhotos` channel remains
available for compatibility but is not exposed by the Composer UI.
`composer/importFiles` and `composer/pasteFiles` write only to the originating
session's Electron-owned scratch directory. None adds a host RPC method or
changes the host protocol version. Renderer-supplied absolute source paths are
never accepted by the picker import channel (ADR 0181).

### composer/commands

```ts
composer/commands() -> { commands: ComposerCommand[] }

type ComposerCommand = {
  /** Slash name typed after "/", unique across the merged list. */
  name: string;
  kind: "template" | "builtin" | "plugin";
  title: string;            // display title (templates: name)
  description?: string;     // template frontmatter / palette title
  argumentHint?: string;    // template frontmatter `argument-hint`
  source?: "project" | "user"; // template provenance
  id?: string;              // builtin/plugin palette id for execution
};
```

Templates load from `<workspace>/.pi/prompts/*.md` and
`~/.pi/agent/prompts/*.md` (project wins name conflicts; short TTL cache).
Without a workspace only user-global templates, builtins, and plugin
commands return.

A source that fails is not an empty command list (**D613**, issue #795).
Submit-time resolution distinguishes three outcomes: a resolved
builtin/plugin/extension command dispatches locally, a template, an unknown
alias, and a command entry without a dispatchable id stay on the prompt path,
and an unreadable source refuses the submission. The refusal is deliberate —
with the source down the composer cannot prove `/rebuild` is not a builtin, and
a control command sent to the model as literal text is acted on. The refusal
keeps the draft, shows `chat.slashCommandSourceUnavailable`, and leaves the TTL
cache cold so the next submit retries the read; a warm cache keeps resolving
through a source blip.

### fs/index

```ts
fs/index() -> { entries: FsIndexEntry[]; truncated: boolean }

type FsIndexEntry = { path: string; kind: "file" | "dir" };
```

Workspace-rooted relative paths for the `@` menu: `git ls-files -co
--exclude-standard` fast path, ignore-set recursive walk fallback,
directories derived from file paths, 8000-entry cap with `truncated: true`,
short TTL cache per root. Fails closed to an empty list without a
workspace. Fuzzy filtering happens renderer-side.

### composer/pickFiles and composer/pickPhotos

```ts
composer/pickFiles() -> { token: string | null; canceled: boolean }
composer/pickPhotos() -> { token: string | null; canceled: boolean }
```

Both dialogs run in Electron main. The Composer uses `pickFiles` as its single
file/image entry point: it accepts regular files without a type filter, and the
importer classifies each result as an image or file from MIME/extension metadata.
`pickPhotos` is retained as a compatibility channel for older renderer clients.
Directories are not part of the MVP picker contract. When the user selects
files, main stores the native paths against a token bound to the invoking
`WebContents`, with a 60-second lifetime and one-shot consumption. The
renderer receives the token but never receives the selected absolute paths.

### composer/importFiles

```ts
composer/importFiles({ sessionId, token }) -> {
  files: ComposerPastedFile[];
}
```

Electron main consumes the sender-bound picker token, resolves each recorded
path through `realpath`, requires an existing regular file, applies the same
20-file / 64 MiB per file / 128 MiB total limits as clipboard transfer, and
copies the bytes into `<data_dir>/scratch/<sessionId>/pasted/` under a
UUID-backed sanitized name. The token is deleted before import starts, so it
cannot be replayed. The returned `ComposerPastedFile` records are the only
paths the renderer stores or dispatches, so a picker selection cannot leave an
external source path in the prompt or bypass the attachment-root boundary.

### composer/pasteFiles

```ts
composer/pasteFiles({ sessionId, files }) -> {
  files: ComposerPastedFile[];
}

type ComposerPasteFile = {
  name?: string;
  mimeType?: string;
  /** Set for generated large-text pastes so host-owned clipboard history can retain the text. */
  recordHistory?: boolean;
  /**
   * `auto-text` marks the UTF-8 text the Composer generated from one oversized
   * clipboard text paste. Additive and optional: main files it in the session's
   * owned `pasted/text/` directory instead of `pasted/`.
   */
  origin?: "auto-text";
  data: ArrayBuffer;
};

type ComposerPastedFile = {
  path: string;     // UUID-backed absolute storage path
  name: string;     // sanitized original leaf display name
  kind: "image" | "file";
  mimeType: string;
  size: number;
};
```

Electron main verifies that `sessionId` resolves to a durable host session,
limits the request to 20 files, 64 MiB per file, and 128 MiB total, strips
renderer-provided directory components, and writes unique names below
`<data_dir>/scratch/<sessionId>/pasted/` with exclusive-create semantics. The
renderer holds returned paths and kind metadata in transient reference state,
displays `name`, and submits them through `AgentPromptRequest.attachments`.
Main persists image bytes by SHA-256 and adds a path fallback only when the
selected model cannot receive that image as a visual block. Clipboard bytes
never enter the persisted prompt or host agent message as base64.
An automatically converted long text paste is the one path-shaped reference that
does not stay a path. Main stores a payload carrying `origin: "auto-text"` in
`<data_dir>/scratch/<sessionId>/pasted/text/`; a picked, dropped, or clipboard
file keeps the user's own name under `pasted/`. When the submitted prompt text
names a file inside that owned directory, main replaces the marker with the
file's exact UTF-8 text in the content sent to `pi-desktop/agent/prompt`,
bounded by the same 64 MiB paste limit; a missing file, a swept directory, or an
oversized file fails the send with a coded error. That directory is the only
provenance — the file name never decides — so a manual file named like a paste
stays a reference, and pastes saved before the directory existed stay
reference-only. The persisted `UiMessage` keeps the compact `@path`, so the
transcript and history are unchanged, and every send path (new turn, steer,
queued delivery, retry) applies the same rule.
The stored name is display metadata, not the reference: a canonical `@path`
pasted back from a sent message may show the original clipboard leaf once the
host resolver confirms the file is in this session's own `pasted/` directory
and the leaf carries the exact staging prefix. The reference path, persisted
message, and model-facing `@absolute-path` keep the full stored path, and a
file that only looks like a paste is never relabeled.
Invalid sessions and malformed/oversized payloads fail with an IPC error, and
the operation cannot write to the workspace.

### clipboard/recordPaste

```ts
clipboard/recordPaste({ text }) -> { ok: true }
```

This renderer-to-main channel is accepted only from the main application window
and records text already supplied by that window's user-initiated Composer paste
event. It never reads the OS clipboard. Empty text is ignored by the bounded
history store.

### prompt/enhance

```ts
prompt/enhance({
  sessionId?: string | null;
  draft: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
}) -> { enhancedDraft: string }
```

This is an independent, one-shot completion with no session history, tools, or
attachments. Electron main resolves the provider/model and credentials, so the
renderer never receives a secret. Empty drafts, slash-command drafts, missing
models, and provider failures return the common `Result` error envelope.

### speech/getStatus, speech/transcribe, speech/synthesize

```ts
speech/getStatus() -> SpeechStatus
speech/transcribe({ sessionId?, path, mimeType?, language? }) -> { text }
speech/synthesize({ sessionId?, text, voice?, format? }) -> { path, mimeType, dataUrl? }
```

Host speech is independent of chat. Bindings live on `AppSettings.speech`.
Audio bytes never enter the renderer. See spec `20-speech.md`.

### app/openFeedback (D313)

```ts
app/openFeedback() -> { ok: true }
```

Electron Main builds a fixed GitHub bug-form URL
(`https://github.com/vastsa/PI-Desktop/issues/new?template=bug_report.yml`)
and opens it with `shell.openExternal`. Query fields `app-version`, `os`, and
`environment` are filled from Main-owned version info. The renderer cannot
supply a URL. Construction that leaves that origin or template is rejected.
This channel does not cross into host-core and does not change the host RPC
protocol version.

## 13d. Local MCP control API (D370)

PI-Desktop can expose a local automation surface for an external Agent without
changing the renderer preload contract or host RPC protocol. The server is
disabled by default and starts only when the Electron process receives:

```text
PI_DESKTOP_MCP_CONTROL=1
PI_DESKTOP_MCP_PORT=37123       # optional; defaults to 37123
```

Electron Main binds `127.0.0.1` only and serves Streamable HTTP MCP at
`/mcp`. The selected port may be `0` in tests to request an ephemeral port;
normal desktop configuration uses the default or an explicit local port. The
server uses MCP protocol version `2025-06-18` and supports `initialize`,
`notifications/initialized`, `ping`, `tools/list`, `tools/call`,
`resources/list`, and `logging/setLevel`. `initialize` negotiates `2025-06-18`
or the compatible `2025-03-26` value and never echoes an unsupported client
version. Listen is asserted to be loopback after bind. It accepts the standard
POST transport; GET is handled with 405 because this server does not offer an
SSE stream. Clients poll `pi_session_get` or `pi_agent_status` for turn
progress.

### Connection and authentication

The server creates a 256-bit random bearer token on first use and stores it in
the Electron user-data directory as `mcp-control.token`. It writes the current
connection record to `mcp-control.json`:

```json
{
  "active": true,
  "serverName": "pi-desktop",
  "protocol": "streamable-http",
  "url": "http://127.0.0.1:37123/mcp",
  "token": "<redacted>",
  "pid": 12345,
  "startedAt": "2026-09-09T00:00:00.000Z"
}
```

Both files are written with mode `0600` where the platform supports POSIX
permissions. Every request must include `Authorization: Bearer <token>` (the
`X-Pi-Desktop-Token` header is retained for simple local clients). Requests to
other paths, requests without the token, and methods other than
POST/DELETE/OPTIONS are rejected. The server is stopped before Electron waits
for host shutdown and the manifest is marked inactive.

When an `Origin` header is present, its hostname must be `localhost`,
`127.0.0.1`, or `::1`; absent Origin is allowed for non-browser MCP clients.
After initialization, requests must carry the issued `Mcp-Session-Id` and may
carry `MCP-Protocol-Version` `2025-06-18` or the compatible `2025-03-26` value.
Unknown session ids and unsupported protocol versions are rejected at the HTTP
boundary.

### Tools

The named tools cover the common Agent workflow:

- `pi_app_info`
- `pi_project_get`, `pi_project_list`, `pi_project_open`, `pi_project_clear`
- `pi_session_list`, `pi_session_create`, `pi_session_get`,
  `pi_session_rename`, `pi_session_fork`, `pi_session_delete`,
  `pi_session_configure`
- `pi_agent_prompt`, `pi_agent_status`, `pi_agent_stop`, `pi_agent_abort`,
- `pi_plans_pending`, `pi_plans_resolve`
- `pi_workspace_diff`, `pi_fs_list`, `pi_fs_read`

`pi_control_describe` returns the reviewed operation catalog. `pi_desktop_invoke`
accepts an operation id and positional IPC arguments:

```json
{
  "operation": "project/set",
  "args": ["/path/to/project"]
}
```

Only main-process channels registered in the reviewed catalog are available.
The first-version catalog is the project/session/Agent/workspace flow plus
reviewed reads. Secret get/set/delete channels, provider/OAuth/MCP secret-write
paths, settings writes, plugin/marketplace install, window/OS control, and
renderer-only native picker/dialog channels (including `plugin/loadDev`) are
not exposed. Secret-shaped argument fields are stripped before IPC dispatch.
Each catalog entry is tagged `read`, `write`, or `dangerous`; dangerous
generic operations and the named session-delete, session-configure, and
plan-resolution tools require `confirm: true`. That flag is an agent
acknowledgement, not a desktop user prompt. All calls still pass through the
existing IPC handler validation, host permissions, workspace boundaries, and
error model. Both the text payload and `structuredContent` are size-bounded to
512 KiB (`MAX_RESULT_CHARS`). A larger answer is not returned verbatim: it is
replaced by `{truncated: true, reason: "MCP_RESULT_LIMIT", preview: "<the first
512 KiB of the JSON>"}`, so an external caller can never receive a silently
shortened payload. If an oversized answer comes from `session/get`
(`pi_session_get`) and carries a `compaction` record or a `compactions` history,
Main projects each record to the compact identity (`createdAt` and
`details.generation`) and checks the size again before returning the truncation
envelope. This lets a long session's transcript survive when its unbounded
`ContextCompactionRecord` (`summary` / `retainedTail` / `details.modifiedFiles`)
alone caused the overflow — including the case where the newest `compaction` is
already compact but the unbounded `compactions` history alone still exceeds the
limit, which no `messageLimit` / `contentLimit` reduction can fix because the
overflow is independent of the transcript page. Results already under the limit
retain their full compaction details, and the desktop's own session detail is
unchanged.

The six `session/collaboration/*` operations are first-party-plugin-only: they
require an authenticated plugin tool invocation context, so they appear in
`pi.desktop.listOperations` and are callable through `pi.desktop.invoke`, but
they are excluded from the MCP-visible catalog (`tools/list`,
`pi_control_describe`, and the `pi_desktop_invoke` operation enum) and an MCP
caller cannot invoke them.

After successful **mutating** external calls, Electron Main may emit the existing
`pi-desktop/session/event/changed` event with additive fields:

```ts
{
  reason?: string;
  projectPath?: string | null;
  selectSessionId?: string;
}
```

The renderer refreshes sessions and applies project/session selection from that
event, so an external Agent can create a session, open a project, or submit a
prompt while the visible desktop follows the same state. A control-server
startup failure is logged and does not prevent the desktop from launching.

## 14. Error Codes — Initial registry (extensible)

| code | Meaning |
|---|---|
| `AGENT_BUSY` | The current session already has a running turn |
| `AGENT_NOT_FOUND` | Session does not exist |
| `MODEL_NOT_CONFIGURED` | No available model |
| `PROVIDER_SECRET_MISSING` | Missing API key |
| `TOOL_DENIED` | Permission denied |
| `TOOL_TIMEOUT` | Tool timed out |
| `WORKSPACE_REQUIRED` | Project directory required |
| `PATH_OUTSIDE_WORKSPACE` | Path out of bounds before an explicit outside-path permission decision |
| `INTERNAL` | Uncategorized internal error |

## Native Pi session routing (ADR 0254)

`pi-desktop/session/list` returns both Desktop and native summaries. Each summary
may carry `source: "desktop" | "pi-native"`, capability flags, and a stable
`readOnlyReason`; clients normalize omitted source to `desktop` for backward
compatibility. `session/get`, `session/open`, `session/fork`, `agent/prompt`,
`agent/stop`, and `agent/abort` route opaque `native-pi:` ids to the Node
sidecar. Native file paths never enter renderer payloads.

Native rename/delete/move/revision/configuration/scratch/Plan/Goal/queue/
collaboration operations return an explicit unsupported/invalid-argument error.
`session/fork` for a native id returns `{ session: SessionDetail }` for one new
child JSONL and never mutates the parent; an anchor id that is not a message on
the active branch is `INVALID_ARGUMENT`. The fork response carries the child's
whole projected transcript (`messageStart: 0`, `hasMoreBefore: false`) at full
fork parity, independent of general detail paging. Forking reuses the same
source ownership state list/detail report: an owned idle runtime keeps its
lease, while a live/remote/malformed foreign lease rejects with
`NATIVE_PI_SESSION_BUSY` and a changed owned source with
`NATIVE_PI_SESSION_CHANGED`. Unexpected filesystem failures surface as a
path-free `NATIVE_PI_FORK_IO_ERROR`.
Native continuation refusal codes include `NATIVE_PI_SESSION_BUSY`,
`NATIVE_PI_SESSION_CHANGED`, `NATIVE_PI_PROVIDER_UNAVAILABLE`, and
`NATIVE_PI_PROJECT_UNTRUSTED` plus format/newline/cwd-specific codes.

Native compact rejects with `CONTEXT_COMPACTION_RETIRED` (ADR 0355) before
Desktop host/queue access, like every other compact surface; queue push/list
reject with `NATIVE_PI_UNSUPPORTED`. Queue remove/prioritize continue to take an opaque
host `turnId`, not a session id: native paths never create host queue entries.
Supporting a native queue later requires an explicit source/session contract;
a turn-id prefix is not source authentication.

Native events include `user_message_persisted` with `optimisticMessageId` and a
projected durable `message`. The renderer replaces that submission identity in
live/cache/retained state before normal completion refresh. Identical-text
submissions remain distinct; SDK entry IDs are never rewritten. Desktop event
semantics are unchanged. Native terminal completion follows SDK settlement,
not intermediate retry/compaction loop ends. Native abort never invokes
`replaceSessionMessages` and reloads durable detail after abort returns.

### Provider ordering

`pi-desktop/providers/reorder({ id, targetId, placement: "before" | "after" })`
returns `{ ok: true }` and forwards to host `providers.reorder`. The sandboxed
preload permits this channel through the shared IPC registry. Invalid placement
or missing providers returns `INVALID_PARAMS`; configuration and defaults are
unchanged. See [provider configuration](12-provider-config-schema.md).

## 15. Cloud configuration sync

The Settings → Cloud sync page uses the following renderer-to-Main channels;
all are forwarded to the Host-owned `configSync.*` RPC methods. The page is
available in all builds and carries an Experimental badge. Channel names stay
stable; connection inputs
and results use the S3-only contract in `types/config-sync.ts`:

| IPC channel | Host method | contract |
|---|---|---|
| `pi-desktop/configSync/getState` | `configSync.getState` | redacted status, category selections, preview counts, and pending approval summaries |
| `pi-desktop/configSync/test` | `configSync.test` | S3 conditional-write probe and verified cleanup; returns `{ ok: true, conditionalWrites: true }` without persisting configuration |
| `pi-desktop/configSync/configure` | `configSync.configure` | validates the endpoint, stores encrypted local sync metadata, and enables the vault |
| `pi-desktop/configSync/syncNow` | `configSync.syncNow` | runs one Host-owned two-way sync or local-snapshot backup, according to the saved mode |
| `pi-desktop/configSync/pause` | `configSync.pause` | pauses or resumes this device only |
| `pi-desktop/configSync/unlock` | `configSync.unlock` | unlocks the local vault for the current process/device |
| `pi-desktop/configSync/approve` / `reject` | `configSync.approve` / `configSync.reject` | records a digest-bound local activation decision |
| `pi-desktop/configSync/mapProject` | `configSync.mapProject` | binds one opaque project/group identity to one or more explicitly selected local folders, preserving primary-root order |
| `pi-desktop/configSync/listHistory` | `configSync.listHistory` | lists the saved mode's latest 30 indexed revisions; never emitted as a state-change event |
| `pi-desktop/configSync/restore` | `configSync.restore` | sync publishes a new shared revision with propagation acknowledgment; backup restores locally without changing cloud history; both retain recovery/approvals |
| `pi-desktop/configSync/changePassword` | `configSync.changePassword` | CAS-rewraps the vault key header without returning keys or secret values |
| `pi-desktop/configSync/disconnect` | `configSync.disconnect` | removes local sync metadata and keys; it does not delete remote vault data |

Input passwords are accepted only for the operation that needs them. No raw
secret, vault key, decrypted resource, or remote archive crosses back to the
renderer. The `configSync.changed` event carries the same redacted state and
is emitted by Host-originated changes, including the Host scheduler. Main is a
transport/lifecycle coordinator and does not schedule, merge, encrypt, or
apply configuration.

A manual sync reports `configSync.progress` while it runs: the phase
(`capture`, `download`, `merge`, `upload`, or `apply`), the units
done and total for that phase, and the bytes when they are known. A long upload
of many resource objects is therefore not an interface with nothing to show.
Background polls report nothing, since only the manual path has a caller
watching.

## 16. Live Voice API

Live Voice is an app-owned call path described in [live-voice.md](live-voice.md)
whose ownership is bound to the main window. Its DTOs are defined in
`packages/shared/src/types/live-voice.ts`; the preload exposes only the
allowlisted channels below. Main derives the owner from the invoking trusted
frame and sends call events only to that frame. No payload can supply an owner
identity or credentials. The docked widget window draws the call chrome without
owning the call, so its three channels are validated separately and never enter
owner derivation.

| IPC channel | Direction | contract |
|---|---|---|
| `pi-desktop/voice/live/status` | Renderer → Main | redacted feature status, binding readiness and settings revision |
| `pi-desktop/voice/live/prepare` | Renderer → Main | idempotent call preparation by request ID; synchronously reserves the shared microphone lease |
| `pi-desktop/voice/live/connect` | Renderer → Main | connects a prepared call; Codex may include a bounded SDP offer |
| `pi-desktop/voice/live/setMuted` | Renderer → Main | sets mute state with a monotonically increasing capture epoch |
| `pi-desktop/voice/live/reportMedia` | Renderer → Main | reports capture, connection and release lifecycle; release acknowledgement is required before lease reuse |
| `pi-desktop/voice/live/reportPlayback` | Renderer → Main | bounded list of played PCM cursors used for interruption/truncation |
| `pi-desktop/voice/live/reportDelegation` | Renderer → Main | reports a provider-requested delegation; v1 rejects execution and never forwards it to Agent/MCP |
| `pi-desktop/voice/live/reportControlApplied` | Renderer → Main | acknowledges a supported provider control or a rejected unsupported action |
| `pi-desktop/voice/live/end` | Renderer → Main | idempotently ends an active call or cancels its pending request |
| `pi-desktop/voice/live/heartbeat` | Renderer → Main | keeps the owning call alive while its renderer is responsive |
| `pi-desktop/voice/live/event/changed` | Main → Renderer | redacted call phase, error, notice and activity updates |
| `pi-desktop/voice/live/event/port` | Main → Renderer | transfers exactly one call-scoped `MessagePort` with its call ID and one-time nonce |
| `pi-desktop/voice/live/event/control` | Main → Renderer | provider control request, limited to the explicit v1 control vocabulary |
| `pi-desktop/voice/live/event/transcript` | Main → Renderer | transient bounded transcript event for the current call |
| `pi-desktop/voice/live/widget/visibility` | Widget → Main | the docked widget's own presentation decision and the content box it needs; Main shows or hides that window accordingly |
| `pi-desktop/voice/live/widget/action` | Widget → Main | a call action pressed in the docked widget; Main validates the sender and forwards it to the owner frame, which runs it |
| `pi-desktop/voice/live/widget/ownerState` | Main window → Main | what only the owner frame knows: its own failure code (for example a refused mute) and whether the bound work session waits on a decision; neither is in the call view |
| `pi-desktop/voice/live/event/widgetState` | Main → Widget | the authoritative call view plus the owner's own failure code and waiting-decision flag, pushed to the docked widget window |
| `pi-desktop/voice/live/event/widgetAction` | Main → Main window | the forwarded widget action the owner frame has to run |

The `MessagePort` is provisioned only after successful owner validation, then
relayed by preload to the renderer window. The owner echoes the per-call nonce
in its first `hello`; Main accepts the port once and only after the call ID and
nonce match the prepared call. Its binary frames are bounded PCM audio, capture
epochs, release acknowledgements, playback cursors and protocol readiness
signals. It is not a generic IPC tunnel: it carries no provider
credentials, arbitrary commands, workspace paths, Agent messages or durable
transcripts. A port is closed on call end or owner loss.

The docked widget window is not a call owner and can never become one: it is
refused on every owner-validated channel with `PERMISSION_DENIED`, exactly like
any other renderer. Main answers its two channels only when the sender is that
window, and the owner's own failure code arrives through the main window, which
is the frame that ran the action. A widget action never changes call state by
itself: it is forwarded to the owner frame, and the resulting state reaches the
widget through the same authoritative view the owner receives.
