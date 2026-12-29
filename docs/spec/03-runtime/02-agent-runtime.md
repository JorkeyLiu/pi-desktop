# 02. Agent Runtime

## 1. Goal

Applied decisions: **D002/D003/D008/D158/D189/D190/D193/D194/D278/D378**.


Wrap pi into a product runtime that desktop layers can consume safely.

Core packages:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-agent-core`

## 2. Runtime placement

Agent loop runs in a **Node/TypeScript pi sidecar**, not in renderer.

```text
packages/agent-runtime/*
apps/desktop/electron/* (supervisor)
crates/host-core (tool execution + permissions)
```

## 3. Core objects

### 3.1 PiRuntime (Node)
- init models/providers
- create Agent
- bind tool bridge
- subscribe/normalize pi events

### 3.2 AgentHostFacade (Electron main)
- session routing
- process supervision
- IPC translation

### 3.3 Host Tool Bridge (Rust)

Every tool executed through this bridge — built-in, plugin, MCP, or
runtime-owned — is not delivered until it has an appropriate presentation
meeting [`08-component-spec.md` §9.1a](../04-ux/08-component-spec.md), which
asks the producer contract to declare the tool's name, arguments, chosen
surface, and which half of the result envelope (`content` text or structured
`details`) is authoritative.

- receives tool call requests
- applies permission policy
- executes builtin/plugin tools
- returns normalized tool results

The Node runtime normalizes text and image content from host tool results,
including MCP `content` blocks and bare plugin content-block arrays. Well-formed
image blocks are transported as image blocks and retained when tool history is
restored; capability metadata does not filter them (D664 / ADR 0334). Malformed
image entries are ignored without failing the tool call.
Embedded MCP text resources contribute their `resource.text`, and MCP resource
links contribute a one-line `[resource link]` reference, to the model-visible
text alongside sibling text blocks; binary resources are not inlined. When no
text block is available, the JSON fallback likewise keeps image `data` and
resource `blob` bytes out of the model-visible text.

## 4. Runtime API (package-level)

```ts
interface AgentRuntime {
 prompt(input: PromptInput): Promise<{ turnId: string }>
 steer(input: RuntimePrompt, expectedTurnId: string, message: UiMessage): { accepted: boolean; turnId: string }
 requestGracefulStop(): { requested: boolean }
 abort(turnId?: string): Promise<void>
 getStatus(): RuntimeStatus
 dispose(): Promise<void>
 subscribe(handler: (event: NormalizedAgentEvent) => void): () => void
}
```

`requestGracefulStop()` is a one-shot request for the active runtime. The pi
loop evaluates it after `turn_end`, once the current assistant response and
tool batch have completed, and emits a normal `agent_end` before another model
request. It does not cancel an active provider stream or running tool. An idle
runtime returns `{ requested: false }`; immediate `abort()` remains the
separate cancellation path. `abort()` resolves only after the named active
operation has completed its cancellation cleanup, so the same runtime can
accept a follow-up prompt as soon as the abort request returns.

### 4.0 Active-turn steering

`steer` validates the current turn identity before changing any state, then
queues user input through pi-agent-core's native steering queue in `all` mode.
The current provider request and any started tool batch finish first; all
accepted input is included at the next model-request boundary within the same
durable turn. A live provider request is not rewritten or aborted. Main owns
attachment validation and transcript persistence as for ordinary prompts.

Queued input retains its renderer message id when pi consumes it, including
when another input arrives before the initial user message has been consumed.
An admission after pi's last queue poll suppresses the terminal event and
continues once pi has released the run, with the same turn identity and without
a second public `agent_start`. Existing context/provider recovery takes
precedence over that continuation. Successfully enqueued immediate steering
acts only on its target active instance: main-session steering (Alt+Enter or
send-immediately) targets the root instance, while a parent model's
`TaskSteer` and the transcript panel's `agentSteerSubagent` target the
addressed child instance. Steering wakes both a parent that is idle
waiting for background delegates and every active `TaskWait` of that target
instance — including a `TaskWait` registered after the steering was enqueued
while that steering is still unconsumed; it does not cancel
those delegates. `TaskWait` returns `details.status: "interrupted"`, includes
the current delegation states, and tells the parent to handle the new user
input before waiting again. The same durable turn and pending reports remain:
neither an interruption nor a wake by itself consumes a report: a report
settled in the same tick may ride in that tool result, but delivery is
counted only when the result is accepted into history (`TaskWait` below).
Already-started ordinary tools are not interrupted — `TaskWait` is the
yielding exception — and the delegates being waited on keep running. This
interruption is immediate-steering-only: a non-immediate follow-up in the
ordinary FIFO, an internal runtime message, a completion/programme wake, and
cancellation (Stop/abort/`TaskStop`) keep their existing semantics and do
not by themselves produce this `interrupted` return.

Abort, graceful stop, fatal errors and terminal settlement close admission.
Accepted but unconsumed input remains transcript/context history and is removed
from pi's steering queue so it cannot execute independently on a later turn.
An ordinary follow-up stays in the separate Host-owned FIFO until durable turn
finalization. A steering failure must not terminate the active run.

  A steer may carry the send-time model selection resolved by Electron main
  into a full provider binding (provider/model/auth/transport/thinking). The
  runtime adopts it at the next provider-request boundary (`prepareRequest`):
  the in-flight request keeps its binding, the returned model persists in the
  loop config for the rest of the turn, and the runtime fields and agent state
  move to the same binding a steering continuation would start from. That
  boundary covers every request of the turn, including the first request of a
  continuation pi starts without a completed turn to prepare. Multiple steers
  collapse to the latest selection at the request boundary, so the latest steer
  before the boundary wins; dispatched requests keep per-request attribution.
  The pending binding clears when the turn settles, aborts, or disposes, so it
  never leaks into the next turn.

### 4.1 Session title generation

When the first prompt is sent in an ordinary local session whose title is still
a recognized placeholder, the renderer immediately requests the deterministic,
whitespace-collapsed 48-character fallback through `session/deriveTitle`. With
an explicitly configured global fast model, Electron main independently starts
a one-shot completion from only the bounded first prompt; this does not wait for
the first assistant response. A missing fast model, failed request, or unusable
result leaves the fallback in place. The optional `fastModelProviderId` and
`fastModelId` settings are independent of the active session model, and there is
no implicit fallback to that model. Only the first prompt triggers this flow.
The one-shot system prompt asks for a recognizable sidebar topic label in the
user's language: typically 6–14 Chinese characters, 3–6 English words, or
comparable brevity in other languages. It keeps the core subject, intent, and
distinctive technical names without deleting essential specificity, excludes
polite preambles, background, repeated information, and procedural detail, and
permits only the bare title. Chinese and English input/title examples guide the
format. These are prompt instructions only; the existing 72-codepoint safety
ceiling and 48-codepoint fallback are unchanged.

Host-core accepts the fallback only while the stored title is a recognized
placeholder with `default` source. Generated titles are written by
compare-and-set against the expected title and source, so manual renames and
another generated title win races. Neither write changes `updated_at`. The
feature does not invoke local credentials for remote or Pi-native sessions;
those session types retain their existing title behavior.

The standalone Session Titles plugin remains compatible and may continue using
its existing `session.autoTitle` permission and title APIs. This feature adds no
plugin permissions and does not broaden plugin transcript access. Host-core
continues to own title source and persistence in schema v23.

## 5. Prompt flow

1. load the durable session and reject a missing session
2. resolve that session's mode/provider/model and project binding (app/current
   workspace defaults are legacy fallback only)
3. resolve the complete Pi catalog metadata record for the exact provider/API
   URL and model and clamp the durable session thinking level to its nearest
   supported value; an ID absent from the snapshot uses the explicit generic
   fallback
4. validate model/secret availability
5. reject if session busy; the renderer queues a user-facing next prompt and
   does not call this path until the current session reaches `agent_end`
6. validate structured attachments at Electron main's session-bound path
   boundary, persist image bytes by SHA-256, and retain only attachment refs in
   the durable user message. An explicit image within the 10 MB inline bound
   is read into memory whatever the catalog or binding metadata says; an
   over-size or unreadable explicit image fails the send visibly instead of
   becoming a path (D664 / ADR 0334), while a non-image file keeps streamed
   hashing/copying and its file reference
   A `pi-desktop://session/<id>` link in the draft is resolved in the same step
   into a bounded excerpt attachment: the same project only, the current
   conversation dropped before any read, and the runtime quotes it to the model
   as one `<session_reference name="…" session="…">` block ahead of the user's
   own words
7. snapshot the effective shell ID and dialect for the turn
8. start pi turn with the resolved session configuration and effective
   thinking level; HTTP 429 setup and stream failures use the runtime-owned
   silent ten-retry budget, while other transient transport/provider failures
   share a runtime-owned bounded ten-retry budget across the setup and stream
   phases (D127, D186, D245, D258, D378)
9. stream normalized answer and thinking events to UI
10. on tool calls, delegate to Rust host bridge with the durable `sessionId`;
    host resolves the session-bound workspace root
11. if pi finishes a message with `stopReason: "error"`, finalize any partial
    assistant bubble with a structured `UiMessage.error`, persist it in the
    transcript, and emit a normalized lifecycle `error` event carrying the
    same provider `AppError`; even a failure with no answer text remains a
    visible assistant error message
12. finalize and persist successful answer/thinking blocks independently

While an active turn has no new transcript row, the runtime emits a normalized
`status` event that names the quiet interval: `starting` for the prompt
handoff, `waiting-model` while a provider request waits for its first assistant
event, `preparing` after a tool batch and before the next request,
`compacting` during a context checkpoint, `recovering` during a silent-turn
re-run, `retrying` during a bounded provider backoff, and
`waiting-subagents`
while the parent waits for delegated work (including each running target's
latest coarse child action). The renderer keeps the phase scoped to the session
and clears it when assistant or tool activity starts, or when the turn
terminates. This is observability only; it does not add a second agent loop or
a completion percentage.

A running runtime-owned handoff is not one of these phases. It rides its
own transient `handoff_activity` event (ADR 0360), emitted only from the
boundary that owns the attempt, for the main session and for a delegate
alike, and only while a summary send is actually in flight or retrying
inside the one boundary loop, plus exactly one terminal frame. Each frame
carries only real runner values: the stable per-attempt `operationId`
(minted once, reused across retries and the terminal frame), the owner
(`main` or `delegate`; the envelope carries session/delegation identity),
the candidate `generation` the attempt would install (installed count + 1,
confirmed installed only by a `completed` terminal), the 1-based real
`attempt` and its raw-attempt `maxAttempts` limit (the existing
at-most-3-sends budget), and `startedAt`, the first send's epoch-ms origin.
For a main-owned attempt the runner additionally freezes three optional
numeric trigger-evidence values once per operation, before the first
send, and stamps the identical values on the generating, retrying, and
terminal frames of that operation: `thresholdTokens`, the actual
resolved token threshold (the main owner resolves percent-or-token
settings through `mainSelfHandoffThresholdTokens` and hands the runner
`context-tokens` settings, so a percent trigger is reported in resolved
tokens, never as the stored percent), and `estimatedContextTokens`, the
decision occupancy (`budget.tokens`, the same number the trigger
decision and hard-limit guard used). `latestMeasuredContextTokens` is
the raw latest real provider usage participating in that estimate — the
`estimateContextTokens(messages, model)` anchor (`usageTokens` when a
last-usage anchor exists), read once by the main owner into its snapshot
— and is absent when there is no anchor. It is a component readout, not
a subtotal the other two reconcile against. Each field is independently
omittable when invalid or inapplicable (non-token trigger, missing
measurement), values are frozen so owner-side snapshot mutation mid-loop
cannot change later frames, and delegate frames carry none of these
fields, unchanged. Older producers omit some or all; older consumers
ignore them. No threshold, retry, or persistence behavior changes.
Terminal frames settle truthfully — `completed` (durable install reached;
a stop after the commit point is still `completed`, never `cancelled`),
`cancelled`, or `failed`, each with `disposition` (`installed` | `failed`
| `cancelled` | `stale` | `disposed`), `endedAt`, and for `failed` only the
short reason category — and no frame claims an install a refused durable
write did not make. Boundaries that never send emit nothing, the event is
never persisted as a transcript row and never carries summary text, and a
backoff inside a handoff boundary stays this event rather than an ordinary
`retrying` phase.

The runtime constructs exactly one pi `Agent` per durable session. Plan does
not select a second model, planner service, permission implementation, or
runtime. The same Agent changes its planning state and tool registry after a
host-confirmed transition.

### 5d. Bounded provider recovery and diagnostics (D186, D245, D259, D378, ADR 0091, ADR 0128, ADR 0206)

Provider request setup and stream delivery are separate failure phases, but
HTTP 429 handling is one response-recovery policy. pi-ai's nested adapter retry is
disabled for this path so the runtime can share one budget across both phases.

`PROVIDER_RATE_LIMITED` receives at most ten retries after the initial
attempt, for eleven provider attempts total. A setup 429 is retried inside the
provider stream adapter. A mid-stream 429 removes the failed assistant from
the next model context and calls `continue()` in the same turn. Both phases
claim the same counter, so a setup 429 followed by a stream 429 cannot reset or
multiply the budget. The captured response status is applied before classifying
the provider message in both phases, so a generic 429 body still enters the
429 budget while known non-retryable classifications remain terminal. The main
session and builtin subagents use the same controller and policy.

429 retries are silent at the transcript lifecycle: no intermediate assistant
error, lifecycle `error`, `turn_end`, `agent_end`, or duplicate assistant
bubble reaches the UI. A normalized `status` event identifies the retry
backoff so the user can tell that the turn is still active. The visible
assistant message id is reused when a retry starts, replacing any partial
content in one bubble. End events are emitted once by the final successful or
exhausted attempt. An abort during the wait cancels the timer and prevents the
next provider request.

The delay follows the OpenCode-style order `retry-after-ms`, `retry-after`
seconds, `retry-after` HTTP-date, then exponential backoff. The fallback starts
at 2 seconds and grows exponentially with up to 25% positive jitter; every
server or calculated value is capped at 30 seconds. The runtime captures the
failed response status and headers from fetch because pi-ai's ordinary response
callback only covers an established response.

Non-429 transient failures share their own bounded response-recovery budget of ten
retries after the initial attempt, for eleven provider attempts total. The budget
is shared by request setup and stream delivery, so a fault that moves between
phases cannot reset or multiply it, and it is separate from the 429 budget. It
admits exactly `NETWORK_ERROR`, `TIMEOUT`, `STREAM_FAILED`, and retryable
`PROVIDER_ERROR` — including a gateway `502`/`503`/`504` that arrives before
headers or mid-stream. Authentication, model-selection, malformed-request,
context, and other non-retryable errors do not enter either provider replay
path, and a non-retryable `PROVIDER_ERROR` from a malformed 400/422 request
stays terminal.

Both budgets reset after a complete, non-error, non-aborted model response,
including a response that requests tools. The next model request starts with
fresh counters and backoff, even within the same user turn. Receiving HTTP
headers, partial text, or changing failure phase does not reset either budget.
This rule applies to the main session and builtin subagents: a long task with
independent recovered outages must not eventually stop because earlier tool
rounds consumed the budget. One-shot completions still use one bounded budget
for their single response. Persistent failures remain bounded and abortable.

Before surfacing a pre-stream `PROVIDER_ERROR` for HTTP 400/422 whose message
ends in `(no body)`, the runtime makes at most one silent repair attempt with
the generated output-limit fields removed: `max_tokens`,
`max_completion_tokens`, and `max_output_tokens`. This repair does not consume
the transient retry budget or add backoff, and the caller's `onPayload` rewrite
remains active. A second opaque failure is terminal, and an abort before the
repair starts prevents the repair request.

The non-429 delay honors the server first: `retry-after-ms`, `retry-after`
seconds, then `retry-after` HTTP-date, capped at 8 seconds. Captured headers are
retained for every status that can carry a usable delay (429, 408, 409, and
5xx), not for 429 alone. Without a usable header the wait is a plain doubling
schedule of 1, 2, 4, then remains at the 8-second cap for later retries. The
schedule is identical in the request and stream phases so a fault that moves
between them keeps one predictable rhythm. It is deterministic — no jitter —
because it paces one failed request rather than a synchronized rate-limit burst.
A server-stated delay wins outright, including one shorter than the scheduled
wait.

Only the failed request is replayed. The session, its transcript, and its tool
state are untouched: the failed assistant is removed from the next model context
and the same visible message id is reused, so a retry never restarts the turn or
re-runs a completed tool call.

The application setting `infiniteProviderRetry` is off by default. When enabled,
the main session and its builtin subagents skip only the ten-retry ceiling for
`NETWORK_ERROR`, `TIMEOUT`, `STREAM_FAILED`, retryable `PROVIDER_ERROR`
(including 5xx gateway failures), and `PROVIDER_RATE_LIMITED`. The same backoff,
`Retry-After` precedence, visible retry status, and abort/Stop path remain in
force. Non-retryable errors, context recovery, compaction, tool execution, and
one-shot completions are unchanged. The setting can keep billing requests alive
indefinitely until the user stops the turn.
Settings reads expose an explicit boolean for this flag: absent or disabled
values normalize to `false`. Read-modify-write operations on unrelated settings
must remain valid without enabling retries; non-boolean writes stay invalid.
Each retry is abortable and reports its current backoff through the normalized
status event. The `retrying` activity carries the classified error code, the
bounded/redacted provider message, and the HTTP status when known. The main
session, builtin subagents, and plugin one-shot completions use the same
codes, budget size, and precedence.

When the retry budget is exhausted, the final assistant error and lifecycle
`error` are emitted once. Provider failures carry bounded diagnostics in
`AppError.details` when available: `phase` (`request` or `stream`),
`providerStatus`, `providerCode`, `providerWaitMs`, `streamMs`,
`retryAttempt`, the network diagnosis (`networkCategory`, `networkCode`,
`networkSyscall`, `networkHost`, `networkRoute`) and the request correlation
(`requestMessages`, `requestBytes`, `compactionGeneration`). For a persistent
429 or non-429 transient failure,
`retryAttempt` is `10`, derived from the exhausted error class's budget rather
than temporary retry activity state. Credentials and unrestricted response bodies never
enter the event or log. The active-turn status shows the remaining backoff and
the retry budget as `Retrying in 0s · attempt 9/10` in English.

Each retry builds a new request, stream, and `AbortController`; the one piece of
state a retry shares is the process-wide undici dispatcher. When the same origin
fails twice in a row without any response and no fresh attempt reaches it, the
transport is rebuilt once (throttled to one rebuild every 30 seconds, never for
`dns`) before the next attempt, so the retry does not replay into a pool whose
connection is already dead. The rebuild installs the replacement before closing
the previous dispatcher and closes it gracefully, and it reproduces the
configured route, so another session's in-flight request finishes on the pool it
started on and a proxy is never silently dropped.

### 5e. Silent-turn recovery

An ordinary turn that ends with no tool call and no visible assistant text is invisible
to the user: reasoning is never rendered, so a conclusion written only there
did not arrive. 15 of 255 recorded sessions ended a turn that way, and the
user's only recourse was typing "继续".

The runtime detects it at `message_end`: the stop was neither an error nor an
abort, the message requested no tools (no `toolCall` content part), and the
visible text is blank after trimming. Reasoning content does not exempt a turn
— a thinking-only turn is exactly the case that needs recovery.

Recovery mirrors §5d and is bounded the same way: at most one re-run per run.
The silent assistant is dropped from the model context (`continue()`
refuses a transcript ending in an assistant message, and an empty one is not
worth resending), a short no-output instruction is appended to the system
prompt for that one continuation, and the bubble id is reused so a recovered
turn leaves no empty row behind. The silent attempt's `turn_end` and
`agent_end` are suppressed; the re-run emits the single terminal lifecycle.

Recovery is armed inside `message_end` and carried out once the loop is idle,
so it belongs to every entry point that drives the loop — a user prompt and an
approved plan or goal execution alike. Each entry point clears the recovery
state before it starts and runs the pending recovery after `waitForIdle`,
through one shared implementation of each half. The shared drain also handles
recoveries armed by a recovery attempt before it returns, so a chained failure
cannot leave lifecycle suppression active with no recovery or terminal event.
Skipping either half ends the run with its lifecycle still suppressed and no
recovery attempted, which reaches the user as a session that stopped mid-work
with no error and no retry action. §5d overflow and provider-stream retry ride
the same contract, and a suppression flag left behind would swallow the
*next* run's terminal events.

The one-shot instruction rides on the agent's system prompt rather than the
`prepareNextTurn` hook, because that hook only shapes turns inside a live run
and this run has already ended. It is removed afterwards unless a path-scoped
instruction reload rewrote the prompt meanwhile, in which case the newer
rebuild wins.

If the re-run is silent too, the turn ends as a visible assistant error with
retriable `EMPTY_MODEL_RESPONSE`, which gives the transcript its normal retry
action. No empty assistant message is persisted in either case.

A Host-ledger completion notice (ADR 0239, D446) is the narrow exception:
its prompt already permits no acknowledgement. Main resolves the queued message
by ID, verifies its target session, and constructs provenance from the ledger.
The runtime accepts silence only for `kind: completion` targeting the current
session with nonempty message and reply-to IDs. A silent notice reply emits its
normal completed message and terminal lifecycle without a recovery request or
`EMPTY_MODEL_RESPONSE`. Provider errors and aborts retain their normal handling,
and a provider retry of the same attempt keeps the exception. The original
task/result is not rewritten, and completion notices never request another
callback.

The exception covers exactly the notice's own reply: the first settled
assistant response of the run spends it, whether that response is silent,
textual, or a tool batch. A reply that follows tool results is therefore
ordinary work under this section, and the exception is revoked as soon as an
accepted steering message enters the model context, so a reply to the user
keeps its full re-run and error path. Every new run recomputes it from the
prompt's provenance. Ordinary user input, task/message deliveries, copied
source framing, and restored history cannot enable it.

An accepted silent reply is still not worth resending. Main persists it as an
empty completed row (the transcript hides it and the host stores no text), but
the runtime keeps it out of its entries and out of pi's transcript state, and
the context projection drops any assistant with no content blocks, exactly as
a restored transcript already did. The next provider request therefore carries
no empty assistant message.

Decision D193 and D446 (ADR 0239 amendment); see E2E-146 and
E2E-SESSION-completion-notice-allows-silence.

### 5e.1. *(removed by D670 / ADR 0343 — historical)* Progress-only recovery for approved Plan/Goal execution

The approved Plan/Goal progress-nudge recovery lived here. With Plan and Goal
removed there is no approved execution to recover; ordinary turns keep the
silent-turn recovery in §5e. The removed text is retained in git. See
E2E-146a (superseded lane).

### 5.1 Context checkpoint protection (D158/D203, ADR 0030/0049/0061/0064; main-session summary compaction retired by ADR 0355)

The complete visible transcript and the model context are separate views of
the same session. A durable checkpoint replaces older model context while
the renderer continues to show every original user, assistant, and tool row.
PI-Desktop uses pi-agent-core for the agent loop and stable agent/event/tool
types, and pi-ai for provider-facing requests and message estimation. The
Rust host remains the only durable session owner.

**Main-session summary compaction is retired (ADR 0355).** The runtime no
longer summarizes the main session automatically at a prompt or next-turn
threshold, no longer retries a provider overflow with a compressed context,
exposes no model-facing `new_context` tool and no budget reminders, and
offers no manual `/compact`. The legacy compact surfaces — IPC
`pi-desktop/agent/compact`, sidecar `agent.compact`, RACP `session/compact`,
remote `agentCompact`, and extension `ctx.compact` — stay registered only so
older callers receive an explicit, actionable `CONTEXT_COMPACTION_RETIRED`
error naming Rebuild context; they never generate a summary, never mutate a
session, and never report a silent success.

The only protection left is the true hard limit. The hard boundary is the
model context window minus request headroom: the maximum of a 16,384-token
reserve floor (itself capped at half the window), the model maximum output
capped at 25% of the window, and a 5% safety margin. One calibrated estimate
— pi-ai message estimation anchored on the last reported usage, floored by
the full-request estimate over the conversation messages as the request
will carry them (raw system rows when the transcript has any, priced by the
same journal protocol; otherwise the live system prompt and tool schemas
once) — is compared against that limit at prompt preflight
(including the pending user message) and at every next-turn preparation.
Below the hard limit the turn proceeds unchanged, including above the
former 90% trigger. At or above the hard limit no provider request starts:
the turn ends with a terminal, actionable `CONTEXT_TOO_LARGE` error telling
the user to run Rebuild context (`/rebuild` or the context inspector). The
complete history and any pending user message are preserved, and nothing
retries by discarding them. A provider-reported overflow is likewise
terminal `CONTEXT_TOO_LARGE` with no compressed retry; the classifier
recognizes every overflow wording pi-ai's `isContextOverflow` recognizes
(including Bedrock's `prompt is too long: N tokens > M maximum` form), while
Bedrock's token throttle stays rate limiting.

**System-journal budget protocol.** The retained journal may accumulate many
`system` rows, but a request does not send them all as-is: provider preparation
(`resolveTranscript(context, supportsMidConvoSystemMessages)`) folds them into
one effective leading system message unless the target model's compat declares
mid-conversation system support (only a model carrying compat can prove
that flag — a full `Model`, or a partial model that itself carries compat;
a compat-less partial model folds). Folding is `getCurrentSystemMessage`: later `content`
appends, `sections` replace by name with `null` deleting the section, and tool
declarations resolve to the current set. Every context budget in the runtime
prices what the next request would actually send under that preparation, never
the sum of retained journal rows: the main hard-limit/preflight and
handoff-trigger estimate, delegate budgets, and the output-cap input estimate
and clamp all follow the same rule. With a real provider-usage anchor, the
anchor is chosen on the original committed journal and keeps its historical
position: its token count already contains the folded system as of that point,
so only the effective positive growth past it is charged — `max(0, folded
current system − folded system at the anchor)`, the baseline folded from the
original prefix up to the anchor — plus the true non-system tail after the
anchor (post-anchor system rows are not charged individually on the folded
path). If no system row existed in that prefix, the amount of system inside
the anchored usage is unknown, so the baseline is 0 and the whole effective
current system is charged exactly once rather than manufacturing the current
prompt as its own baseline. With no usage anchor, the estimate is the one
effective folded system snapshot plus every non-system row. On a provider that
supports mid-conversation system messages, preparation sends each update in
place, so each actually transmitted system row is charged instead (with an
anchor, every post-anchor row including system rows; without one, every row).
A conservative consequence on the folded path: when the effective system
shrinks past the anchor, the `max(0, delta)` floor earns no credit — the
estimate retains the last actual usage until a later anchor replaces it.
Cross-model switch: an anchor produced by a different model (its assistant
row's (api, provider, model) identity differs from the current model's)
measured the prefix under an unknown preparation — the identity triple
alone never proves the old model's compat, so no semantics are guessed from
it. When the triples match, anchoring is preserved exactly. When they
differ, the estimate keeps the full measured usage but floors it at what
the prefix costs as the current model will send it (folded once, or every
delta mid-conversation) plus the same tail, so a folded-era anchor can
never understate a mid-conversation request; the reverse direction keeps
the larger measured usage until the next same-model anchor resets it — a
deliberate conservative overcount bounded by the dropped-intermediate
deltas. With no usage anchor there is nothing to preserve: the whole
journal is priced under the current preparation alone. The
still-streaming row is likewise never read as an anchor
(`estimateLiveContextTokens`): the last committed anchor stands and the pending
row is charged as trailing content. This alignment changes only the charge for
retained system rows: the estimator heuristics (the 3.5 chars-per-token
provider estimate and the output-cap leg's chars/4 plus CJK correction), all
thresholds and hard-limit arithmetic, the raw journal and stored history, and
every persistence format are unchanged, so a folded budget can no longer
double-count rows the request never sends separately.

Stored checkpoints are untouched. `summary`, `fresh_window`, and
retained-tail fallback records written before the retirement still decode,
replay (summary plus the normalized retained tail: at most the latest user
message, or the whole stored window for replay-shaped records), serve as
the rebuild baseline (§5.1a), and keep their generation count. The durable
append/install path is shared with rebuild and undo (§5.1a/§5.1b), which are
gated only at the hard limit, so a rebuild or undo above the former 90%
trigger and below the hard limit proceeds normally. No new setting toggles
any of this. (One opt-in exception follows in §5.1c: a user-configured
runtime-owned handoff summary request — the single main-session summary
path ADR 0357 re-admits. ADR 0355's retirement of every other summary
path is unchanged.)

### 5.1c Runtime-owned handoff (ADR 0357, supersedes ADR 0356)

`AppSettings.mainSelfHandoff` (`{ kind: "off" | "context-tokens" |
"context-percent", value?: number }`, default `off`) opts the **main
session only** into a runtime-owned self-handoff — the one main-session
summary path ADR 0357 re-admits under ADR 0355's retirement. At a safe
boundary, when the §5.1 calibrated estimate over the next request's
effective messages (system prompt and tool schemas included) reaches the
configured threshold, the runtime does not ask the task model anything:
it makes one isolated summary request of its own (below) and installs
the validated reply text as the next context's handoff injection. No
handoff tool is declared on any ordinary request, no request or
reminder message is parked, and no `tool_choice` is forced — the
model-called `MainHandoff` protocol of ADR 0356 is removed, not kept as
a second path. While the setting is `off` there is no declaration, no
summary request, and no install: exactly the behavior before the
feature.

The summary request is isolated from the task conversation. It runs
outside the agent loop on the run's currently selected model, through
the existing provider header boundary — the session's auth, provider
headers, session-affinity/prompt-cache routing, and endpoint selection
ride along exactly as the existing summary requests send them — and it
declares no tools, sends no `tool_choice`, and never continues the
conversation's server-side thread (`disableContinuation`). Only a
non-empty text reply validates: an empty, whitespace-only,
thinking-only, or output-limited reply with no text is a failed
attempt. Its usage is billed and reported through the existing usage
accounting exactly once and is never adopted as the calibration anchor
for the ordinary estimate, so threshold and hard-limit decisions keep
using the task request's own calibrated figure. A valid summary
installs at that same boundary (below); there is no parked submission,
no settle-time prose mirroring, and no suppressed terminal boundary —
the ADR 0356 premature-final-answer machinery leaves with the tool, and
the summary text never becomes an assistant transcript row.

**Summary-request input (D684, ADR 0357).** The input to a handoff
summary request carries tool calls and results as their full recorded
text (complete serialization, no per-tool cap), not as the shortened
execution receipts a rebuild projection produces. One prepared complete
request per boundary — handoff system prompt, prompt template, image
blocks, optional delegation snapshot, and complete tool text — is frozen
once and reused for the estimate and every retry/send. The 2,000-char
tool-result default of classic `serializeConversation` and the
ADR 0282 / D445 reduced/chunked sizing remain traditional-compaction
machinery only; they neither cap nor rescue a handoff request. Full input
text improves what the summarizing model can preserve; it promises no
absolute lossless carry-over, and no wording in this section may be read
as such a promise. Over-budget behaviour has two distinct gates: the
hard-limit guard uses snapshot or measured full occupancy — never the
summary-request estimate — and waits (`over-hard-limit`, no send, unknown
occupancy fails closed) at or over the hard limit; separately, if the
prepared complete request's estimate exceeds the summary-input limit,
the boundary fails without sending, truncating,
chunking, or falling back, charging the failure streak once (an identical
fingerprint is then suppressed). Traditional compaction is untouched by
this input rule: the delegate protection pass (ADR 0299) and every legacy
summary record keep their existing sizing, caps, and fallbacks. Alongside
the conversation being summarized, the summary request may name only the
run's current direct tasks that are still active or eligible to be
collected — each by agent, identity, and status, and solely when the
spawning `Task` recorded an actual short `description` (trimmed, at most
200 chars), that description; the full brief (`task`) and any report body
never ride along, there is no objective fallback, and a missing or
oversized `description` simply omits the field. The summarizing model
decides how that context is woven into the natural narrative summary; no
fixed outline is imposed for it. That task context lives only in the
summary request: the runtime does not splice a task roster into the
installed recovery body (the main injection is exactly the summary text;
the delegate handoff message keeps its existing framing), exposure to the
summarizing model marks no task report consumed and adds no
model-consumption state, and it does not by itself trigger an immediate
further handoff — collection, consumption, and re-arming keep their
existing paths and safeguards.

The boundary lifecycle is shared with delegate handoff (the delegate
passage below) rather than forked: the same decision safeguards — a
boundary's summary attempt may make up to 3 raw provider retries and
charges the failure streak **once** for that boundary (3 consecutive
failed boundaries gate re-asking), 2 consecutive no-progress rollovers,
the two-tool-call rearm, with a progressive rollover resetting the
no-progress streak — the same safe-boundary evaluation points, and a
single-flight rule (at most one summary request in flight per run; a
boundary reached while one is running reuses that attempt). The main
threshold arithmetic is unchanged: driven with a context-tokens snapshot
whose value is the resolved main threshold, percent preconverted against
the adopted model's full `contextWindow` (128k fallback, `ceil`, firing
at `>=`). Retries are gated by the failure kind under the existing
classifications (the runtime provider-error classifier the summary
transport carries, plus pi-ai's quota/billing pattern from ADR 0282 —
never a second hand-rolled pattern): deterministic provider failures
(auth, quota/billing, malformed request, model-not-configured) fail
on the first send and are never retried; transient ones (5xx, 408,
429 rate limits, network/stream/timeout) retry behind a bounded,
cancellable backoff (1s, 2s, capped at 8s) inside the one boundary
loop (no pi-ai retry policy rides underneath, so retries never
stack); invalid output (empty/thinking-only/output-limited/
oversized) retries immediately under the same bounded raw-attempt
budget with no provider backoff. No summary
request is sent at or over the full measured-occupancy hard limit; an
unknown/unmeasurable occupancy estimate fails closed (no send).
Cancellation (abort or dispose) before the durable commit discards the
attempt and makes its result unusable; a stale result — the source
context, run identity, or model binding changed after the request
captured its input — is rejected before commit, never installed. Once
the checkpoint has committed, a late cancellation or staleness signal
reports the installed checkpoint truthfully as persisted instead of
claiming a rollback. Before commit, on any genuine failure the run keeps the
exact context it had, no checkpoint is filed, no user input is
swallowed, and the boundary is charged once to the shared failure
streak. Counters reset only after a successful install. An explicit
pre-commit cancellation/staleness/disposal is not a failure: the main
transaction's typed cancelled outcome is carried through the runtime
adapter as `{installed:false, reason: cancelled|stale-identity|disposed}`
to the shared runner, which discards the attempt uncharged — its own
request charge rolled back, the failure streak neither charged nor
reset, no checkpoint filed. A plain `false` or throw from the install
callback is a genuine install failure charged once, even if an abort
signal fired during the install; cancellation is never inferred from
signal state. While an attempt
is running the runtime emits the `handoff_activity` event above with its
real operation identity, candidate generation, attempt count, and limit;
exactly one terminal frame settles it, and a cancellation or staleness
rejection before commit settles it with nothing installed, exactly as the
install truth requires (ADR 0360).
The main attempt's snapshot also carries its frozen trigger evidence
(above): the resolved token threshold, the decision `budget.tokens`,
and the raw latest-measured anchor when one exists, identical across
that operation's generating, retrying, and terminal frames. The
renderer reduction is scoped by the
envelope's own run identity (`turnId` / `parentToolCallId` / delegate
`agentName`): a run's start clears only its own scope's operations
(including a previous run's terminal), its end drops only its own scope's
non-terminal operations and retains its terminals until that same scope
next starts, and no other run's — main or sibling delegate — operations
are touched; the first terminal frame for an operation wins over any
later duplicate or racing frame.

A validated summary installs through the checkpoint transaction below:
system + the §5.1a message-flow retention (this automatic install is unchanged by the manual rebuild) of the raw transcript
after the latest real compaction + the boundary notice + exactly the
latest injection (the summary text, user-role, transient; its only home
is the retained tail — the durable `details.mainHandoff {version,
generation}` record is identity-only and never carries the body). The
installed checkpoint's mark carries that validated identity as the
additive `mainHandoff {version: 1, generation}` field (and nothing on any
other family), so the transcript row can name the handoff and its
generation from identity alone (ADR 0360,
`03-runtime/01-ipc-protocol.md` §6).
The checkpoint is persisted **before** anything observable replaces the
context (`strategy: "task_flow"`, `rebuildMode: "message_flow"`); a
failed write installs nothing and the run continues on the old context.
Generation continues across restarts from the chain, counting only
records whose generation is a safe integer: a malformed or
metadata-missing record never seeds a count, and its generation label
may restart from the valid records while the checkpoint's retained
context stays safe. Legacy records carrying a `text` body are still
accepted, but the body is never authoritative — the retained tail is
(an older app reading a new identity-only record may restart its count
at 1; replayed context is unaffected). Neither the boundary notice nor
the injected text is reabsorbed into the raw transcript as a user row —
the absorb boundary provenance-matches replayed tail messages and skips
them, so later rebuilds project the raw rows only. A restart replays
the latest checkpoint plus the raw tail after its boundary. The same
running task, delegations, and resources continue — an install is a
context operation, not a lifecycle event.

Evaluation happens only at completed boundaries: `prepareNextTurn`
after a turn/step (manual queue drained first, extension context hook
after); and the per-request hook of a fresh prompt/continuation after a
steer-carried model binding is adopted, the incoming prompt counted. A
queued undo blocks advancing (and re-evaluates at the next safe boundary
while still above the threshold); pending steering defers an install
until that input lands. A manual queued drain at the same boundary
re-reads the context it installed before any summary request is
captured, so the summary is written against the post-drain context,
never a pre-drain snapshot. The token kind stores raw tokens (1000–1,000,000,
remembered default 200000, edited in k tokens); percent stores whole
percent (1–100, remembered default 80), against the full window — a
percent whose token threshold exceeds the model's hard limit never
fires and the §5.1 hard-limit error remains the guard. The threshold is
captured at launch and compared by the runtime launch identity
(`matches`): a saved change never touches an in-flight request and
takes effect at the next prompt's launch, like a model switch; there is
no live setter. Generic compaction is not restored by this exception:
no automatic threshold/next-turn compaction, no overflow compressed
retry, no `new_context` tool or budget reminders, no `/compact`, and no
new toggle beyond this setting.

All three main boundaries — manual rebuild, undo, and handoff-summary
install — commit through one checkpoint transaction with exactly one
durable-before-install commit: a single capture yields one immutable
view, pure preparation decides the retained tail, boundary, and source
proof (the capture's tail `source` for a tail boundary;
`anchorSource` from the same snapshot for an anchored boundary —
anchored plans file proven or not at all) plus row provenance, all
validated before anything persists. One rule covers every boundary
below, idle and undo included (ADR 0365): the runtime files only from
a trusted persistent `session.getCompactionSource` snapshot, never
from the live entry view, with no source-less fallback; and every
'baseline' or 'most recent actual compaction checkpoint' in §5.1a /
§5.1b means the most recent *validated* source-bearing checkpoint —
an isolated source-less record (or a record based on one) is never a
baseline, a restore target, or undo availability. The runtime boundary, not the lifecycle,
arbitrates manual-before-auto ordering (a queued manual operation
drains before a handoff install advances; the lifecycle never decides
that order itself). A cancellation-generation guard refuses a
transaction before its durable append — after preparation and after
view resolution alike, and on dispose — while an append already made
is never rolled back: the outcome reports the installed checkpoint as
persisted. An idle immediate rebuild is likewise phrased entirely
against its durable capture: it files with the capture's own source
proof and its in-force base (tail `source`, or `anchorSource` for an
anchored plan), so the host verifies the prefix it already verified
for the capture. There is no live-fallback equivalence substitute and
no source-less filing at the live boundary on any path — an anchored
plan and an undo included. When the capture cannot supply the needed
source (a null tail source, a boundary absent from the snapshot, or a
Host that cannot serve `anchorSource`), the operation fails or is
refused, installs nothing, and leaves the previously validated
checkpoint untouched; an undo refused this way keeps the active
rebuild and its undo availability exactly as they were. A queued drain
and a handoff install are durable-required on the same terms. Install contracts differ by owner under the shared protocol:
manual operations emit compaction events (a cancelled manual rebuild
ends `ok:false` with `TURN_ABORTED`), while a handoff install emits no
manual queue event and returns a typed soft outcome, leaving the run on
its original context when the summary or the write failed.

### 5.1a Context rebuild: one deterministic projection (D671, ADR 0344)

A context rebuild is a manual, deterministic second projection of the same
transcript: it installs a model-context checkpoint built from the session's
current baseline plus the raw rows after it, without asking the model for a
summary. There is exactly **one** manual rebuild operation and one projection
it installs; no surface offers a projection choice, and no caller can select
one. The `mode` field stays in the request shape for source compatibility
only: new manual requests carry no `mode`, and a `mode` still supplied by an
older caller is ignored on a new manual rebuild — it does not select, refuse,
or alter the projection (a value outside the existing
`ContextRebuildMode` type remains an invalid request, exactly as before).
Historical checkpoints written under the former two-mode choice keep decoding
and replaying exactly as they did, including their recorded `rebuildMode`
reading; only a new manual rebuild is governed by the single projection
below. The rebuild triggers are the builtin command
`builtin.agent.rebuildContext` (`/rebuild`, with no slash argument), the
Rebuild action in the composer context inspector, and the per-message
anchored **Rebuild context here** entry on a completed assistant turn's
action bar — each a direct action asking no confirmation and no projection
choice, because a rebuild is undoable and the raw transcript is untouched,
unlike delete; undo has its own entry points in §5.1b. Main-session summary
compaction is retired (ADR 0355, §5.1): neither operation adds a threshold,
setting, schedule, or model tool, and a rebuild or undo is refused when
its installed view would reach the true hard limit or when its trusted
persistent snapshot cannot supply the filing source ADR 0365 requires.

An anchored rebuild carries `anchorMessageId` — the last durable message id
of the chosen turn — as an inclusive end: the transcript head through the
anchor is projected and every row after the anchor is kept verbatim raw. An
absent anchor on an idle session rebuilds through the tail; a non-anchored
request accepted while a turn is running instead freezes its safe prefix at
acceptance (below, D683). An anchor that is not found in the transcript is
refused and installs nothing.

The projection starts from the baseline: the most recent actual compaction
checkpoint — `summary`, `fresh_window`, or retained-tail fallback — carried
forward as its summary/window, plus the raw transcript rows after its boundary;
with no actual compaction the baseline is the full raw transcript. Earlier
rebuild and `context_restore` checkpoints are never a source, so repeated
rebuilds converge on the same baseline and a rebuild after a compaction never
resurrects raw rows from before that boundary. The eligible history for the
cut is exactly this baseline's raw rows inside the rebuild's eligible range —
through the anchor, or through the frozen cut for a queued non-anchored
rebuild (§ below) — never widened past it. Rows deleted, forked away, or
superseded by a revision are not part of that replayed history and can never
supply the cut.

**The single cut.** The projection makes one deterministic cut inside the
eligible history, at the latest positively finalized user-facing assistant
response (defined next). History **through** that response — inclusive of
its turn — projects under the message-flow retention below; history
**strictly after** that response projects under the task-flow retention
below. With no positively finalized response in the eligible history, the
whole eligible history is task flow; when that response is the last row of
the eligible history, the whole eligible history is message flow. The
search spans every turn and stops at no user or turn boundary: a steer, a
stop-and-continue, a change of topic, an error, a crash, or a retry after
that response does not retire it — only a later positively finalized
response replaces it as the cut. Rows after the anchor or frozen cut are
not projected at all: they stay verbatim raw, exactly once, as the suffix.
The cut is a single response boundary, never a position inside a tool
call/result pair: no projection slice tears a call from its result, and a
turn whose work is still open has no finalized response to cut at. The two
slices are independent — no receipt, checklist, or pair is synthesized
across the cut and no `TodoWrite` state crosses it or a round — and their
statistics are the sum of the two slices. A new manual rebuild records this
projection truthfully as `rebuildMode: "hybrid"` in its checkpoint
`details` and in the installed mark (below), in the same `task_flow`
strategy family and with the same retained-tail shape as the historical
records.

**Positively finalized responses.** Persisted assistant messages may carry
the additive optional per-message field `responseFinality`:
`"non_final" | "final"` — in a Rust transcript stored in the message metadata,
in a native SDK session carried as described below — omitted from the wire
when absent; an unknown stored value reads as absent.
Every newly persisted assistant message starts `"non_final"`, including
tool-only, progress-only, and automatic-continuation messages. It becomes
`"final"` only at the runtime's terminal boundary — reached with every
suppression and continuation gate behind it, after the
automatic-continuation decisions for that execution have settled — never
at `message_end`, never at a bare status-complete or turn-completion
signal, and never at a bare end that a continuation may yet follow.
Promotion applies only to the trailing, positively settled answer of the
run: `status: "complete"`, non-empty text, no error (including not
error-flagged), the provider's normal stop (`stopReason: "stop"` on the
frame — never `length`, `toolUse`, `error`, `aborted`, `pending`, or
`deferred`), and no tool activity after it settled. It is a metadata-only
transition: every other field of the row stays byte-identical, and the two
explicit states digest differently by design. An unclean shutdown
therefore leaves the message `"non_final"`, and no restart or later replay
promotes it retroactively.
Native SDK sessions use the same birth stamp and the same promotion rule in
the append-only shape their session file allows (there is no entry-update
API): a newly appended assistant message itself carries the canonical
`non_final` field at SDK append, and promotion appends a separate `custom`
seal entry `pi-desktop/response-finality` carrying
`{messageId, responseFinality: "final"}` on the active branch — the sealed
row is never rewritten. Read projections overlay a row's seal over its
birth stamp, so the effective value every reader sees is the same `final`;
a seal that fails to land leaves the row `non_final` everywhere. Legacy
native rows carry neither stamp nor seal and stay absent. Qualification for
the cut is
stricter than the stamp alone: an explicit `"non_final"` is a hard no and
never falls back to structural selection, and every candidate — stamped
`"final"` or legacy — must carry visible text, carry no tool calls, and
carry no error/abort/length evidence (no `error`, `length`, `aborted`,
`deferred`, or `toolUse` stop reason, no `error`/`aborted`/`streaming`
status, and no error fields). An explicit `"final"` then qualifies on its
own. A message with no `responseFinality` at all is legacy/unmarked —
absence is neither `"final"` nor `"non_final"` — and carries no positive
execution receipt: it qualifies only as its turn's trailing user-facing
response candidate under the existing structural selection, subject to the
same evidence disqualifiers above, never for being an error record,
progress text, or a tool round. That fallback has an explicit limit. When
the eligible slice ends inside its last turn — an anchor stopped there
while the turn continued beyond the slice — the last turn yields no
structural candidate at all: its slice-trailing text is only
slice-trailing, may be progress the next row retires, and never
legacy-qualifies as the cut (an explicit `"final"` stamp in that turn
still qualifies, since execution-end evidence does not depend on the slice
boundary, and closed earlier turns are unaffected). The symmetric limit is
acknowledged, not hidden: bare legacy text at a true end of history, with
no stamp and no stop/status evidence either way, is inherently ambiguous —
no receipt distinguishes a finished answer from progress whose execution
died before settling — and the existing structural rule reads it as the
trailing candidate as a compatibility fallback for old closed direct
replies. Where the fallback does not establish a candidate, the uncertain
turn stays on the task-flow side of the cut and is not folded as a final
answer. Rows provider replay refuses (visible-only failed/aborted
settles) and, for a frozen prefix, every row of the click-current turn can
never be the cut under either rule. No boundary is widened to make an
uncertain turn the cut.

**Through the cut: message-flow retention.** The same baseline and raw rows
project into a conversation-only view for this slice:

- every original user message is kept as itself, in transcript order and with
  its own role, and the shared image rule below applies unchanged;
- each assistant turn folds into one reply message — that turn's answer text as
  it was recorded, including the error text or partial text of a turn that
  failed, was aborted, or ended mid-answer — so a failed or interrupted reply
  stays readable instead of disappearing. The fold keeps provider-valid order:
  no empty message, no assistant message carrying a call without its result,
  and no orphan tool result;
- reasoning, process chatter (the intermediate status narration a turn emits
  while it works, which is not that turn's reply), historical ordinary tool
  calls and results, hosted-search rounds, delegation instructions and reports,
  and the `TodoWrite` checklist payload are omitted rather than folded into
  receipts; a successful `Skill` load keeps its complete call/result pair,
  because a loaded document is instruction rather than execution noise, and a
  failed or skipped one is omitted;
- a successful `asktool` question with the answer the user actually gave is kept
  as one complete pair, because the answer is the user's own semantics rather
  than execution noise;
- the system journal's declarations and tool activation state, and whatever a
  running turn already holds, stay the runtime's own frame exactly as in the
  task-flow slice; the projection neither rewrites nor summarizes them, so the
  next request keeps the effective tool set.

**Strictly after the cut: task-flow retention.** The remaining eligible rows
are retained explicitly:

- every original user message and every parent assistant text message is kept
  as itself, in transcript order and with its own role — so an unanswered
  tail after the last finalized answer (a new prompt, a steer, a stop, a
  failure, or a still-open turn) stays task flow across those events rather
  than being folded as an answer;
- historical thinking, and ordinary tool calls and results — arguments and
  results, including a subagent `Task` instruction and its report — become a
  short execution record naming the tool and its outcome;
- only the latest successful session checklist (`TodoWrite`) state recorded
  inside this slice is kept; no checklist state crosses the cut;
- a successful `Skill` load and a successful `asktool` question are kept as
  complete call/result pairs, because a loaded body or an answered question is
  instruction, not execution noise;
- the chronological system journal keeps its declarations and tool
  activation/removal state, so the next request carries the effective tool set
  without invented historical instructions (§7.0.0).

**Shared image rule.** In either projected slice no original image bytes are
kept in the projected prefix, in a user or assistant message or in the
retained `Skill` / `asktool` result content. Every text block, role, and order
stays exactly as recorded, so a path or link the message itself carried stays
and nothing is invented, captioned, or summarized. Where the message recorded
the placement its image block replaced — the `@path` text the prompt carried —
that recorded reference is put back where the block sat, once per image and
never duplicated, never derived from the image bytes and never a path the
message did not record; a message whose only content was an image keeps its
place and role as that reference, or behind one fixed omission marker when no
reference was recorded, because an empty user message or tool result is not a
request a provider accepts. Rows recorded after the boundary are the full raw
transcript, images included, and undo replays the raw rows with their images
subject to the existing attachment limits.

**Context boundary notice.** The model reads exactly one fixed notice at the
boundary the rebuild created. It sits at the end of the projected history and
before the first message recorded after the rebuild boundary, so every later
request carries it once at that seam instead of once per rebuild or beside
each later raw row. The text is a fixed literal, never model output, and it
states the reading rules for the rebuilt range together with the single cut
that built it: history through the latest positively finalized assistant
answer reads as conversation-only replies — one reply per turn, with process
chatter, tool receipts, and checklist payloads omitted and a successful
`Skill` pair kept — while history strictly after that answer (the whole
range when there is no such answer) keeps the original user and assistant
text, with earlier tool calls and their results appearing as receipts that
describe completed calls and are not calls awaiting action, and earlier
reasoning not retained; in both parts images from the earlier history are
omitted while the paths and links the original message carried are preserved,
and messages after the notice are the unmodified raw transcript. A new
manual rebuild installs the fixed hybrid notice (`HYBRID_BOUNDARY_NOTICE`);
a historical checkpoint replays the notice stored with it verbatim; no
notice is invented for an older record.
It is not a summary, carries no conversation content, and costs no
provider request —
it only tells the model how to read the rebuilt range. A second or third
rebuild moves that one notice to the newest boundary instead of adding
another, and undo installs a raw restored view, which carries no notice at
all; an actual compaction that replaces the rebuild view drops it with the
replayed tail. The notice is the last message of the replayed `retainedTail`,
reaches the model in the same user-role runtime frame as a compaction summary,
and its own text says it is runtime context rather than a user instruction. It
adds no `details` field and moves no storage schema version.

**Boundary and queueing.** An idle request runs immediately. A request made
while a turn streams is accepted, recorded as queued, and runs at the rebuild's
own safe boundary: after the current provider request and its tool calls have
fully settled, and before the next model request of that turn — including the
first request of a continuation the loop starts without a new user prompt — so
no context is swapped under a live stream and no extra model request is made
for the rebuild. The runtime drains the queue at that request boundary rather
than at one fixed loop hook, so an ordinary completed turn and a keep-open
steering continuation both install the projection on the request that follows.
A turn that makes no further request keeps its terminal drain: the accepted
rebuild still applies and persists once the run settles. Input the runtime
retained for the continuation stays a post-boundary row and appears exactly
once; the checkpoint anchor is a transcript entry that already existed, never a
row the request hook wrote. The IPC and RACP replies report acceptance only;
whether the projection installed arrives as the events below. A queued rebuild
is not `AGENT_BUSY`. Undo (§5.1b) is admitted and drained by the same boundary.

**Frozen prefix for a queued non-anchored rebuild (D683, ADR 0344).** When a
manual rebuild without `anchorMessageId` is accepted while a turn is running,
the runtime freezes the nearest safe prefix at acceptance, synchronously from
the transcript window: every ended UI turn, plus inside the still-open turn
only closed work — settled assistant text and tool-call batches whose every
call has its result. A batch still in flight is excluded whole (the assistant
and every result already returned for it), and a still-streaming assistant
with no transcript row yet is excluded by absence. Rows recorded after that
freeze do not move it, and the queued rebuild installs against the frozen
prefix at the next safe boundary. Identity, not position, carries the freeze
to the drain (tool results keyed by provider call id, other rows by row id,
system rows excluded from the key sequence); a changed baseline or any
exact-prefix mismatch refuses the rebuild (`frozen-boundary-invalid`) and
installs nothing — there is no widening to the drain-time tail. Inside the
prefix, the single cut is searched in that frozen eligible history only:
history through the latest positively finalized response inside the prefix
projects in message-flow retention, and history strictly after it — including
the click-current still-open turn's closed slice, whose progress is not a
positively finalized answer and must neither be folded as one nor dropped,
with its closed batches kept whole — projects in task-flow retention; stats
are the sum of the two slices. A fully-ended prefix ending at a positively
finalized response projects wholly as message flow, and a prefix containing
no such response projects wholly as task flow. Rows recorded after
acceptance never move the cut.
Two boundaries must not be conflated. The *projection* (logical) boundary is the frozen cut: only
messages up to it are projected. The *physical filing* boundary is the drain
capture's own boundary, past every row in that capture: the checkpoint is
filed there, and the rows after the logical cut ride *inside* the installed
checkpoint as a normalized raw suffix in its `retainedTail`, behind the
boundary notice — not as entries after a checkpoint filed at the logical
cut — so they survive a restart and reach the next request raw and exactly
once, including a `TaskWait` report the in-flight batch produces, which is
neither re-projected nor consumed by the rebuild. (An anchored rebuild is
different: the anchor is both its projection and its physical boundary, and
rows after it stay entries after the checkpoint.) This freeze applies only
to that queued non-anchored case: an idle rebuild still projects through the
tail at request time, an explicit anchor still ends inclusively at its
message, and undo keeps its existing restore target and drain. The freeze
introduces no request field and widens nothing.
The transcript divider follows the *logical* boundary, not the filing
one: when the frozen cut stops short of the drain capture tail, the
checkpoint record carries it as the additive optional
`logicalThroughMessageId` (with host-derived `logicalThroughCoord` /
`logicalThroughPosition` projected from that id), and the renderer
places the divider after that row — live, after reload, and after a
restart alike. The durable `throughMessageId`, its coordinates, and the
`source` proof stay the physical filing boundary, unchanged; absent
logical fields (idle, anchored, undo, legacy records, old hosts) place
by the physical boundary exactly as before — a filed source-less
record is isolated under ADR 0365 and places no divider at all — and
no raw row is rewritten
to move the row.

**Events.** A rebuild or undo reports through the compaction pair and adds no
event type of its own. `compaction_start` with `reason: "manual"` and
`strategy: "task_flow"` (rebuild) or `strategy: "context_restore"` (undo) is
emitted when the operation actually runs at its safe boundary, never when the
request is queued. `compaction_end` carries the same strategy: `ok: true` with
the installed `mark`, or `ok: false` with an `error`. A queued operation cleared
by abort or dispose settles as `ok: false` under the `TURN_ABORTED` code, so no
pending request outlives its turn. An unexpected exception while the operation
runs — in the capture, in preparation, or in the commit's create, budget
preview, or candidate derivation — settles the same pair exactly once as
`ok: false`, typed by stage in the transaction outcome (`capture-failed`,
`unexpected-failure`, `persist-failed`); a lifecycle exception carries only
that stage's safe fallback wording, never the thrown text, so no freeform
fault content reaches a surface. A cancel that landed while the stage ran
still settles as cancelled, not failed. One channel is deliberately
preserved as it was: a host append refusal is reported with the host's own
message (the pre-existing persist contract), installs nothing, and leaves
the previously installed boundary untouched. The append is the commit
point. After it, the original install order runs — boundary, active
checkpoint, chain — and the live context is refreshed from the transcript,
so rows recorded while the durable write was in flight are included; if
that refresh faults, the precomputed candidate is installed instead and
the fault is reported through the sanitized diagnostic channel. Ancillary
bookkeeping (the system journal, a stamped mark recomputation) is isolated
the same way, the rich precomputed mark remains the fallback when a stamp
recomputation faults, and exactly one success end is attempted — never
retried when the sink throws, never followed by a failure end, and never
itself turned into a failure by a throwing diagnostic sink. A checkpoint
is reported installed only when it was durably appended and installed.
The single manual operation does not change the strategy family: a new
manual rebuild still reports `strategy: "task_flow"`, and its mark's
`rebuildMode` is `"hybrid"`, the projection that was installed. A historical
rebuild record instead carries `rebuildMode` `"task_flow"` or
`"message_flow"` naming the projection that ran, and that reading is
unchanged: a legacy record without the field reads as `task_flow`. An undo
mark carries no such field.

**Persistence.** A successful rebuild appends one ordinary checkpoint through
host-core and installs its projection for the next provider request. Its opaque
`details` carry `strategy: "task_flow"`, `retainedTailShape: "task_flow_v1"`
beside the `retainedTail` that replays the projection — a restore replays the
whole projected tail verbatim instead of narrowing it — the `taskFlow`
projection statistics (`version: 1` plus counts only), and
`rebuildMode: "hybrid"` recording the single projection that produced the
tail. The checkpoint `summary` is the fixed hybrid marker
(`HYBRID_FLOW_SUMMARY_MARKER`), never model output and never read by the
model. A historical rebuild record instead carries `rebuildMode`
`"task_flow"` or `"message_flow"` — present only on a rebuild record, so a
`summary`, `fresh_window`, or `context_restore` record never carries it
(the handoff install of §5.1c continues to record `"message_flow"`), and a
rebuild record written before the mode existed reads as `task_flow`. That
historical reading is unchanged by the single manual operation. The counts cover the
messages read from the raw rows after the baseline boundary and the messages
projected, the user and assistant messages preserved, and the thinking blocks,
ordinary tool receipts, hosted-search receipts, delegation receipts, retained
`Skill` / `asktool`
pairs, checklist writes, dead messages, and shortened receipt labels the
projection folded, kept, or dropped. They never carry conversation text, and
the receipt count covers only the projection's own generated receipt labels
shortened to their fixed budget — original user and assistant text is never
shortened. Every appended checkpoint, including an ordinary `summary`,
`fresh_window`, or retained-tail fallback checkpoint, also carries an optional
`details.contextUsage` of `{version: 1, beforeTokens, afterTokens, measurement:
"estimate"}`. Both numbers come from the runtime's own context-budget estimator
over the current request input and the candidate request input, including the
system prompt and tool definitions; they are never provider-billed usage or
message counts.

For a rebuild, `beforeTokens` is the boundary the rebuild
replaces — the baseline view plus every replayable raw row through that
boundary, with no projection applied — and `afterTokens` is the candidate
projection. Both are read by the same estimator over the same system prompt,
journal, and tool frame, so the rounded percentage the label shows is the
overall saving at that boundary, never a delta against the projection already
installed: a rebuild with no new rows records the same figure again, and a
later rebuild prices the complete boundary again rather than the projection
it replaces. A `context_restore` (undo)
checkpoint keeps its restore measurement: `beforeTokens` is the view it
replaces and `afterTokens` the restored one. The metric is additive: records
written before it existed carry none, a missing or malformed value is treated
as absent rather than as zero, and the host stores it as opaque detail without
a schema version. The host stays
opaque to those details, as it is for the compaction family; a record without
the marker keeps reading as the `summary` family. The `compaction_end` mark is
built only after the append succeeds, so a refused, oversized, or failed
checkpoint emits no estimate.

**Pricing a rewritten view.** A `task_flow` or `context_restore` view is priced
from its own content, never from a provider usage that history recorded
(D676). Usage inside a replayed tail measured a context this view does not
contain: the raw rows a rebuild replaces, or, for a `context_restore`, rows
that were sent behind the projection the undo removes. Replaying that usage
would anchor the estimate on a projection that no longer exists — a rebuild
would report the tokens it just dropped, an undo would price the restored
payload at the shrunken view's cost, and the next automatic boundary would
compact from the same stale anchor. Every replayed assistant row in those two
families therefore reaches the model and the estimator without `usage`, so
`beforeTokens`, `afterTokens`, the installed live context, and the next
request's budget all read the view's actual content; the fixed system journal,
tool declarations, and the boundary notice are charged on both sides. The
persisted checkpoint keeps the recorded usage byte-identical, and the anchor
is not disabled: an assistant reported after the boundary is an ordinary
transcript row, keeps its usage, and prices the following request from the
provider's own number exactly as before. The existing budget, threshold, and
overflow policies are unchanged.

The projection applies through this dedicated path, and the summary family's
trusted-extension hooks — `session_before_compact` and `session_compact` — are
not emitted for a rebuild. No provider request is issued for one.

An oversized projection, or a checkpoint the host refuses to persist, installs
nothing: the active context, the checkpoint chain, and the transcript stay as
they were, no in-memory projection is switched in, and no summary, trimming,
or other-projection fallback is attempted and no model request is made to
make it fit. The failure is reported as the `compaction_end` failure above.

**What it never does.** A rebuild makes no provider request, builds no task
database or graph, rewrites no transcript row, and deletes no earlier
checkpoint. The renderer draws at most one rebuild row, for the one active
rebuild; a later rebuild moves that row, undo removes it, and no older rebuild
row resurfaces. That row is one static label: it states the checkpoint's
rounded estimated reduction when `contextUsage` recorded one, and the plain
label when an older record has no usable metric. The inverse checkpoint draws
no rebuild row and does not enter the ordinary compaction history; earlier
compaction rows keep their existing presentation. The single projection
belongs to that one line: a later rebuild reprojects the raw baseline
instead of the projection already installed, moves the same row, and records
`rebuildMode: "hybrid"` (`04-ux/08-component-spec.md` §8.4a). All conversation content stays
local to the app and the host: this path has no network or provider boundary.

### 5.1b Undo context rebuild (D672, ADR 0344)

Undo is the manual inverse of the one active context rebuild — including a
rebuild installed under the historical two-mode choice. Its only entry points are the builtin command
`builtin.agent.undoContextRebuild`
(`/undo-rebuild`) and the Undo rebuild control in the context inspector's
action footer. There is no automatic trigger, setting, schedule, or model tool.

**One line, not a stack.** A successful rebuild moves the single logical rebuild
line to its checkpoint; another rebuild replaces that line instead of adding an
undo level, and a later rebuild replaces the same line rather than adding a
second one. Undo is available exactly while the active
projection is that one rebuild, including after restart because the shared
lifecycle state is read from the durable checkpoint chain. It disappears once
undone, so a second undo is unavailable until a new rebuild installs another
active line.

A successful actual compaction — `summary`, `fresh_window`, or retained-tail
fallback — clears the active line, its recorded projection metadata, and undo
availability, because the compaction
is now the effective view; it does not restore raw rows from before that
boundary. A failed or cancelled compaction leaves the active rebuild and undo
availability untouched. A rebuild after a compaction starts from that latest
actual compaction, never from pre-compaction raw rows.

**Restore target.** Undo appends one `context_restore` checkpoint whose
replayable tail is the current baseline plus every raw transcript row recorded
after that baseline through the undo. The baseline is the most recent actual
compaction checkpoint, or the full raw transcript when no actual compaction
exists. It never restores the projection of an older rebuild: after two
rebuilds, one undo returns the baseline, not the first rebuild. It never
restores raw rows from before the latest compact boundary; there is no "full
history despite compaction" mode. The original transcript stays viewable, and
undo rolls back no tool call, executed command, or workspace effect.

**Persistence and guard.** The inverse is one appended checkpoint; no transcript
row, checkpoint record, or earlier compaction is deleted or edited. Its opaque
`details` carry `strategy: "context_restore"`, the `undoOf` id of the single
rebuild it inverts as its only identity metadata, and the replayable tail
snapshot. The inverse records no `rebuildMode`; it inverts whichever
projection is in force — read from the inverted rebuild record's own
`details.rebuildMode` (`"hybrid"` for a new manual rebuild, `"task_flow"` or
`"message_flow"` for a historical one). The detail keys are
runtime-owned; the metadata names no older task-flow checkpoint to restore, and
the host stays opaque to it. Like every installed checkpoint, the inverse also
carries the common optional `details.contextUsage` estimate from the current
projection to the restored one, priced from the restored rows' own content
(§5.1a, D676). The inverse is not an actual compaction, is
excluded from the ordinary compaction count, and draws no rebuild row. The whole
projection is re-estimated before persistence and install; if it would
immediately recompact or exceed the safe budget, the undo is refused; it
is likewise refused — installing nothing — when the trusted persistent
snapshot cannot supply the source its restore boundary files against
(tail `source`, or `anchorSource` for an anchored boundary), never
falling back to a source-less filing. An
oversized projection or a persistence failure leaves the active context,
checkpoint chain, transcript, and undo availability exactly as they were, with
no summary fallback.

**Boundary and events.** Undo uses §5.1a's queue and drain: an idle request
applies at once, and a streaming request is accepted and applied after the
running provider request and its tool calls settle, before the next provider
request — including a continuation the loop starts without a new prompt — or at
the turn's terminal drain. The reply reports admission only, and the installed
operation arrives as `compaction_start` / `compaction_end` with
`strategy: "context_restore"`; a queued undo cleared by abort or dispose settles
`ok: false` under `TURN_ABORTED`. A request with no active rebuild is refused
through the ordinary error envelope and appends nothing, never a false
acceptance. When a successful compaction removes an available undo, the UI
explains that the compaction replaced the view; that copy is UI-owned.

## 5b. Primary Agent selection (no operating modes)

**Unified catalog (ADR 0354).** There is no separate primary-agent pool
beside a subagent pool: `default`, `general`, and every user definition are
rows of the one `AgentDefinition` catalog
(`packages/shared/src/agent-definition.ts`, split into
`agent-definition-types.ts` / `agent-tools.ts` /
`agent-definition-parse.ts` / `agent-organization.ts` / `agent-launch.ts`
with the entry file re-exporting all of them). Identity, scope shadowing,
and launch fallback below describe that catalog's resolution.

Root model origin: a session persists `modelSelectionSource`
(`"user" | "agent" | "default"`, nullable, at the same level as
`providerId`/`modelId` on the session record). Only an explicit Composer
choice writes `"user"`; absent, `null`, or an unknown value is automatic
resolution and never counts as `"user"`. At root launch the precedence is
explicit user selection > the launched agent definition's pin >
environment default, and the explicit user choice covers only the agent
the user is operating — it is not inherited by delegates, whose own pins
(or a spawning `Task` call's pin) apply instead.

*(D670 / ADR 0343: this section supersedes the former `Agent | Plan | Goal`
operating-mode selector, the `OperatingMode` / `ProposalKind` /
`PlanningState` / `PlanExecutionState` projection, the contract-mode approval
pipeline, and the Plan/Goal prompt requirements in §7.2/§7.2a. That history
is retained in git, not rewritten.)*

- There is no product mode. Every primary Agent runs one open common
  harness: the same tools, MCP tools, permission mechanism, model selection,
  and normal termination/cancellation.
- A primary Agent is only a user-owned Markdown persona prompt. The session
  carries `agent_id` (persisted with session metadata); the host resolves it
  through the primary-Agent catalog — project (`<project>/.agents/agents/`)
  shadows global (`~/.agents/agents/`), user files shadow the builtin
  `default` by id — and falls back to the builtin prompt when the id is
  unknown or its file is unusable. A missing or invalid catalog entry never
  fails session launch; it yields a diagnostic and the builtin persona.
- Thinking level is session-scoped and persisted with session metadata.
- Host configuration is mutable only while the session is idle. The renderer
  keeps primary-Agent/model/thinking/permission controls editable during a
  run, treats the latest selection as next-turn state, and flushes one full
  configuration after the terminal event.
- Changing primary Agent, provider, model, or thinking level applies to the
  next turn and recreates the pi runtime when any runtime-affecting
  configuration changes; no in-flight runtime observes a queued renderer
  choice.
- Each session has one active turn and one queued/running execution; a second
  prompt or execution is rejected, while staged configuration is submitted
  only after the session is idle.
- Legacy `plan` / `goal` / `chat` session values, app-settings `defaultMode`,
  and scheduled `mode` / `operatingMode` keys resolve to the ordinary agent
  through the schema v24 → v25 migration with rows and transcript history
  preserved; legacy approval tables may remain inert.
- Identity is the document's frontmatter `id`, and nothing else. A user
  definition is adopted only when its Markdown document states a valid,
  explicit `id` and carries a non-empty persona prompt body. The file name is
  an arbitrary OS-valid `.md` name: it never supplies, changes, or qualifies
  identity, no id is derived from the file name or the display name, and no
  hash handle, alias, secondary id, or app-local ownership record exists. A
  document whose id is missing, invalid, reserved, or repeated inside its own
  scope is skipped silently — an external document is not application
  configuration, so the scan reports no error, surfaces no adoption prompt,
  and writes nothing back to any document.
- `name` and `description` are optional display text, never identity. An
  absent `name` stays absent on disk and renders as the definition's id
  wherever a label is shown. Loading a document never generates a name, and a
  save never fills a field the user did not enter.
- `plan` / `goal` / `chat` stay reserved as ids because every stored-reference
  boundary folds them onto the builtin primary Agent: an explicitly requested
  reserved id is refused, and a document stating one is skipped. As display
  text those words are ordinary.
- Selection resolves the stored `agent_id` by exact id only, highest scope
  first: project over global over builtin, so a user document overrides the
  builtin under the same id. Documents that repeat one id inside the same
  scope are ambiguous, so that whole group is excluded and the id resolves to
  the next scope or the builtin prompt. The builtin id is not a launch
  short-circuit: a user `default.md` supplies the prompt.
- Launch never fails on the catalog: an unknown id, a skipped document, or an
  unavailable catalog yields the builtin persona and a launch diagnostic,
  never a blank prompt. There is no compatibility bridge to an earlier
  identity design, so no filename-derived handle or remembered alias is
  consulted.
- Scope is addressed explicitly. Reads, writes, and deletes name their scope
  and, for project scope, its project path; an update carries the stored
  record's own scope and cannot retarget a same-id definition at the other
  scope, and a caller-supplied file path is never written. A create writes the
  selected scope directory at `<id>.md`; when that path is already occupied by
  an unrelated file the physical name may take a safe suffix so nothing is
  overwritten, while the document's `id` keeps the exact requested value
  (ids are never auto-suffixed).
- An edit writes the document's original path and rewrites only the fields it
  owns — `name` when the document has one, `description`, and the body —
  preserving unknown frontmatter keys, comments, ordering, quoting, and the
  untouched fields' own lines. A `name` or `description` stored as a block
  scalar is replaced together with its continuation lines, so none are
  orphaned. An edit never renames a file the user did not ask to rename.
- The two owned header values are written as plain scalars when the text
  round-trips and as a bounded double-quoted scalar (`\` and `"` escaped)
  otherwise, so quotes at a value's edges survive a save. This is the
  registry's own shallow header format, not a general YAML serializer.
- Historical contract submissions (`SubmitPlan`/`SubmitGoal` rows) remain
  readable as transcript history with their stored status; there is no live
  approval surface anymore and no new submission tool.

## 5c. Thinking capability and stream contract

- Canonical levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`,
  and `max`. Session (and subagent) selectors also accept `omit`, which is
  not a catalog/binding capability: the runtime keeps agent bookkeeping at
  `off` and uses the low-level provider stream so no thinking override is
  synthesized (ADR 0194 / ADR 0295).
- The bundled Pi catalog release snapshot is authoritative for published
  reasoning support, thinking-level mapping, limits, input/output modalities,
  pricing, and other model metadata. pi-ai remains responsible for request
  serialization and adapter compatibility.
- Provider configuration cannot override published reasoning, thinking,
  limits, or other model metadata. `supportsImages` remains accepted on
  persisted bindings as backward-compatible metadata, but it no longer decides
  image transport. `supportsDocuments` is metadata on the same terms: a
  non-image attachment is a file reference the model reads, so no request path
  consults it either (D664 / ADR 0334).
- Unsupported requested levels use the selected Pi catalog model's
  nearest-supported-level rule: scan upward first, then downward. A model
  whose effective metadata states no reasoning support and enables no non-`off`
  level always resolves to `off`.
- Metadata that answers nothing about reasoning — an unclassified or custom
  model with no catalog record, supported-level set, mapping, options, or
  protocol — is not a claim of non-reasoning. An explicitly selected level (or
  one a delegate inherits from its session) is kept as adapter intent: this is
  the same resolution a session applies to its own level, and only that level
  is enabled for the request. The runtime does not invent a capability ladder,
  and the stored default `off` stays `off`. A configured binding ladder or a
  catalog record that does state a supported set still clamps to it.
- Image transport does not start from the published record. The built chat
  model always advertises `image` in `Model.input`, the field pi-ai reads
  before it would replace image blocks with an omission placeholder, so an
  explicit user image is carried for a text-only published row, an
  unknown/custom id, and a stored `supportsImages` value alike. Published
  modalities and the binding value remain metadata on `modelConfig`; a
  provider that cannot read the picture returns its ordinary provider error.
- The effective level is passed to the pi `Agent`; provider-specific request
  serialization remains pi-ai's responsibility.
- Pi `thinking` blocks become `UiMessage.thinking` and
  `message_update.deltaThinking`. They never append to `content` or
  `deltaText`.
- Both producers fold pi-ai `thinking_start` / `thinking_delta` / `thinking_end`
  frames (one per content block, forwarded by pi-agent-core as `message_update`
  carriers) into a shared per-bubble generation-phase tracker. The phase says
  what the model is generating now, not which thinking blocks are open:
  `thinking_start` / `thinking_delta` report `thinkingStatus: "streaming"` even
  while the block is empty, and a real text or tool-call `*_start` / `*_delta`
  reports `"complete"` even when the thinking block never ends (Responses can
  open a tool call before its reasoning item is done; completions stream one
  final finish block). `thinking_end` ends only the block that is currently
  generating, so a late end for an older block never closes newer thinking, and
  text/tool `*_end` markers never move the phase. Every provider-attempt
  teardown completes still-generating thinking through the tracker —
  `message_end`, abort, error, run teardown, and the silent-turn,
  progress-only, overflow, and provider-retry reruns that keep the same visible
  bubble — and drops the tracked generation, so a retry reopens thinking only
  on a real thinking frame. A fresh bubble resets it. Real thinking deltas that
  arrive without typed frames still report `streaming` for compatibility.
- Append-only `message_update` events set `stream: "delta"` and carry only the
  new chunk. The runtime keeps the full `currentAssistant` in memory, coalesces
  deltas every 16ms, and flushes before tool/terminal/abort/error/retry
  boundaries. `message_end` is the authoritative snapshot (D412). A frame whose
  body chunk is empty — real growth with nothing to display, such as streamed
  tool-call arguments — still marks itself delta-shaped by carrying
  `deltaText: ""`, the existing delta field with an empty value. Consumers
  append nothing for it and the row keeps its visible text. Merging two such
  frames inside one coalescing window would leave no delta to send and degrade
  the combined frame into a full snapshot, so the coalescer flushes the pending
  frame first and parks the marker as the next pending one.
- Restored assistant history reconstructs separate text and thinking blocks
  before the next turn. Assistant transport identity is `model.provider` /
  `model.id` (same as live requests), not the account row id — including when
  `seedDelegateMessages` rebuilds a Task(resume) history — so same-model
  Completions reasoning stays in `reasoning_content` under a vendorKey binding.
- Restored history also reconstructs tool call/result pairs from persisted
  tool rows (`toolCallId`/`toolArgs`/`toolResult`), so a recreated runtime
  keeps its full working context — file contents read, command output —
  instead of collapsing to bare chat text (D127). An interrupted tool row
  restores as an errored result; a tool row whose assistant row was lost
  gets a synthesized call-only assistant carrier so call/result pairs stay
  well-formed for every provider API.
- Row-to-message normalization for a restored context is one implementation
  shared by the session transcript, the runtime replay frame, and
  `seedDelegateMessages`. Only the leaf shapes are shared — assistant
  reasoning/text blocks, the synthesized call carrier, and the tool result
  restored from a persisted row — while each reader keeps its own admission,
  transport identity, ordering, image hydration, and budget handling. A
  delegate therefore restores the same tool-result shapes a session does:
  MCP/host `content` blocks, a plugin's bare content-block array (#1360), a
  host `Read` image's top-level `images` array (#1073), and a `ToolSearch`
  activation recorded as `details.activated` or a top-level
  `addedToolNames`, normalized back to `details.addedToolNames`. A row that
  recorded a blank string result restores its JSON text, never the
  missing-result placeholder.
Every runtime hydrates persisted image refs only from the session-bound
attachment, scratch, and project roots, without consulting capability metadata.
Each image remains subject to the 10 MB safety bound, and restored history has a
30 MB aggregate raw-byte budget. The newest refs are considered first; all
eligible images remain image blocks when the history fits, while over-budget or
per-image oversized history images keep the safe `@path` fallback. An image whose message names it inline (`inlinePath`) is
spliced back into the prompt at that position, so a restored turn keeps the
order the user wrote. Reads are bounded by the admitted file size. Base64 is
transient and never restored into durable UI messages or transcript records.
A restored user message that names an automatically pasted text file gets that
file's exact text back in place of the `@path` marker, so a resumed conversation
carries the pasted words the turn that sent them carried. The owned
`scratch/<sessionId>/pasted/text/` directory is the only provenance: a file
there is an automatic paste by construction, and a picked, dropped, or pasted
file one level up — whatever its name — a typed `@path`, another session's
paste, and a paste saved before that directory existed all stay references.
Restore is best-effort, matching the surrounding history contract: a swept
scratch directory, a deleted file, or a file over the byte bound leaves the
compact text the persisted message already holds. The send path is where a paste
that cannot be carried fails visibly.
- Failed assistant messages remain durable diagnostic transcript entries but
  are never restored into pi model context on a later turn.
- A tool-call id is unique in every request. The transcript is an append-only
  snapshot stream that tolerates a retried append, so the same call can reach
  the assembled context twice — under one row id, which the host's keep-last
  read already collapses, or under two, which it cannot. The last view before
  the wire therefore keeps the first occurrence of each `toolCall` id and drops
  a later call or a later result for it, so the pair the provider validates
  stays well-formed; a request with no duplicates is returned unchanged. A drop
  is reported once on the `agent` log channel with the session and the ids
  (D608). Anthropic-family endpoints, including DeepSeek's, reject the whole
  turn with `tool_use ids must be unique` (issue #718), which leaves the session
  unable to continue.
- The guard compares the wire-visible call id — the part before the `|` that
  separates the Responses item id — and drops an assistant message whole once
  every tool call in it was already claimed, because keeping its residual text
  would leave a message sitting between a call and the result answering it. A
  message that replays a claimed call while carrying a new one keeps its new
  call in place; no writer produces that partial replay, and the guard does not
  reorder messages to close the gap it leaves (D620).
- The agent loop owns its context array. `prepareNextTurn` hands pi a copy of
  the live state — for a delegate turn boundary too — exactly as pi's own
  `createContextSnapshot()` does for `prompt()` and `continue()`: pi's loop
  appends each streamed assistant message and each tool result to the array it
  was given, while its `message_end` listener appends the same message to
  `state.messages`, so handing over the live array stored every message of a
  run's later iterations twice. The next turn's first request was built from
  that array, and the duplicate of an assistant message carrying text plus a
  tool call survived as a text-only clone between the call and its result —
  pi-ai then closed the still-pending call with a synthesized output next to the
  real one, and the endpoint rejected the turn with
  `Duplicate tool output for call_id`. In a delegate the same doubling doubled
  the estimate at the following boundary and left the trailing row a fallback
  carries onto a model it cannot resume from (D620).
- Restored checkpoints clear provider usage from retained assistant messages
  for budgeting. That usage measured the pre-compacted request and must not
  make the summary + tail appear as large as the discarded context.
- Runtime recreation and model changes restore the newest valid checkpoint,
  and only through the startup trust gate: the sidecar cold-start read opts
  in with `compactionProvenance: true`; a non-empty served chain installs
  only when the Host echoed the literal `compactionProvenance: true` on
  that same read AND the chain shape re-validates (mandatory `source` per
  record naming its own boundary, established digest tag, `baseCheckpointId`
  naming the previous record — null for the first — and the active
  checkpoint equal to the tail). A missing/malformed echo or any shape
  violation refuses the boot fail-closed — the chain is never truncated to
  a valid prefix — while an empty chain needs no echo and the complete raw
  history serves. The Host echoes the declaration only on the
  runtime-projection shape when that read served a non-empty validated
  chain (see `06-host-rpc-protocol.md` §Sessions, `session.get`).
  Truncation keeps it only when its boundary remains in the live transcript;
  a fork remaps and copies only an anchor-only record, and only when the child
  includes that boundary — a copied source-less record is isolated in the
  child and never serves there (ADR 0365). A proven record is dropped on
  fork: its digest names
  the source session's prefix, and the child's remapped ids cannot be re-proven
  without minting a proof for history the summary never saw.
- A forked session receives a new session id and no shared runtime. Its first
  prompt creates a fresh pi runtime and restores context only from the child
  transcript, including the remapped tool call/result pairs.
- Message-scoped assistant Fork/Edit follows the same rule: the child
  transcript may stop at or replace the selected assistant response, but its
  next prompt cannot reuse the source session's runtime/provider cache because
  the session id and remapped transcript identities are independent (D134).

## 5f. Subagent delegation (D201, ADR 0062, ADR 0089)

The session Agent can hand separable pieces of work to delegates that run in
their own context, in the background, and report back on demand.

**Catalog (ADR 0354).** There is one definition pool: the unified
`AgentDefinition` documents along the primary seam — project
(`<project>/.agents/agents/`) over global (`~/.agents/agents/`) over the
builtins `default` and `general` shipped in `@pi-desktop/shared`. The
organization is a separate global document (ADR 0354). Scope shadowing,
enable provenance, duplicate-id exclusion, diagnostics, and launch
fallback follow §5b. Transcripts keep rendering the persisted agent name
from history.

A definition carries only the agent itself: stable declared `id` (primary
grammar, ≤64 chars; `name` is display text, never an address), `description`,
persona prompt, ordinary-tool selection, and stored model preferences.
`tools` is `"*"` (every applicable ordinary tool the environment offers),
an explicit ordinary-tool name list, or `[]` (deliberately no ordinary
tools); it never selects delegation or position-exclusive tools, and there
is no `inherit` token. `model` is the object pin `{ providerId, modelId }`,
with `fallbackModels`, `thinkingLevel`, and `maxTokens` as stored
preferences. A definition declares no permission scope, no delegation
opt-in, and no depth: retired keys are diagnosed with warnings and ignored.

**Tools (ADR 0089).** Delegation is a four-tool lifecycle, built only in Agent
mode and only when the catalog is non-empty, and all four belong to the Agent
core set rather than the on-demand catalog of §7.1:

- `Task(agent, task, description?, model?, resume?)` — target/goal form: `agent` names the
  target kind, `task` is the goal text, `description` is the short label, `model` is the
  optional model override, `resume` is the explicit chain reattach. The model decides goals
  and results; it carries no timing. Validation (unknown `agent`, empty `task`, unresolvable
  model pin, fully-unavailable definition tools) returns a tool error rather than throwing.
  The delegate starts **in the background** and returns immediately with a `delegationId`.
  Starting fails with a tool error when the session already runs `MAX_SUBAGENT_CONCURRENCY`
  (10) delegates. Legacy model timing args (`timeoutSeconds`, per-call `subagentWakeup`)
  from older provider tool calls are ignored safely and never reintroduce an override.

  The `Task` tool accepts an optional `model` parameter
  (`"provider/modelId"`) that overrides the delegate's model for that run.
  Resolution priority: Task.model parameter → definition frontmatter pin →
  session model. The parent agent sees a model summary in the system prompt
  listing all models marked `availableForSubagents` in provider settings. The
  empty-catalog system summary, Task description and rejected-override error
  point to Settings → Models → edit service/account → model Advanced →
  "Available for AI delegation" → save, and require an exact catalog key
  rather than guessed provider/model keys. If
  the delegation catalog is empty, the prompt tells the model to omit `model`
  and use the definition pin, or inherit the session model when unpinned; an
  explicit key that exactly names the current session provider/model is treated as the same inheritance case. Other
  explicit model keys must be configured and enabled for delegation. Electron
  sends `subagentModelKeys` separately from `subagentProviders`: the latter may
  include definition-only pins, while only the former authorizes cached
  overrides and the model summary. Missing keys default to an empty list;
  successful on-demand resolution is cached separately from launch opt-in and
  does not rewrite definition pins or runtime reuse matching. Grants expire at
  each new parent prompt or approved plan/goal execution; late responses from
  an older turn cannot repopulate the cache. On-demand
  provider matching uses the same unique id/vendor/name rule as pin resolution.
  A changed opt-in list retires the idle runtime on the next launch. Pins remain usable
  by their own definitions when `model` is omitted or when `Task.model` repeats
  that definition's own pin key, even without an opt-in.
  The Task definition catalog displays each default model and treats omitting
  or repeating that key as keeping the default. See
  [ADR subagent-model-opt-in](../../adr/subagent-model-opt-in.md).
  When a model key is not pre-resolved, the runtime asks Electron main to resolve it
  on-demand via the `provider.resolveSubagentModel` RPC. The started `Task`
  result details record the effective `modelId` and resolved `thinkingLevel`
  used for that run. The level is resolved after inheritance and target-model
  capability clamping; `omit` records that no provider thinking override was
  sent.
- `TaskWait(delegationIds?, mode?, minCompleted?)` — result-dependency selector only.
  Converges on running delegations (defaults to all); `mode: "any"` with `minCompleted`
  converges as soon as the first N settle. Settled re-read is cheap and immediate.
  The joined result is batched under `MAX_TASKWAIT_RESULT_CHARS` (50k) so a large
  fan-out cannot overflow one request: each batch carries at least one settled report
  whole, even when that report alone exceeds the bound. Reports a batch defers stay
  pending undelivered until the runtime sends them on the idle resume or the parent
  calls `TaskWait` with their ids — one assembly on both paths, whole reports at every
  step, and the result states how many results were deferred rather than clipping any.
  Delivery is counted at acceptance: a batch is consumed only when pi puts the complete
  carrying message into the parent transcript (`message_end`) — the idle prompt whose
  accepted user message echoes the assembled text, or the `toolResult` answering
  `TaskWait` with it. A prompt rejected before acceptance (busy agent, abort, disposal),
  a replaced, dropped, or failed tool result, and cancellation leave the reports pending
  for a later batch; an accepted batch is never replayed even if the following provider
  request fails. The immediate-steering exception is §4.0: a successfully enqueued
  immediate steer into this instance (including one enqueued before registration and
  still unconsumed) returns its active `TaskWait` as `interrupted` without
  cancelling the waited-on delegates. A program wake is not a failure and does not stop delegates (D328): the wait
  returns a heartbeat (agent, status, elapsed, turns, last tool) plus any finished reports.
  The runtime keeps the parent turn open and delivers remaining reports when they finish,
  even if the parent already stopped calling tools. Only `TaskStop` or user Stop aborts a
  delegate. The wait resolves event-driven (settlement plus per-activity re-evaluation, no
  polling timer) and a progress wake never spins: a tool-call wake advances its per-delegate
  watermark and a context wake disarms until occupancy drops back below the threshold, so
  waiting again after a wake cannot fire on unchanged state. There is no second agent loop:
  progress wakes surface as heartbeats through the same turn owner without consuming any
  report delivery. `TaskWait` is the tool-pending path (the parent model is still inside the
  tool call); the idle-await is the parent-model-loop-ended path with the durable parent turn
  still open — either way the wake continues the SAME turn via the tool return or a runtime
  prompt. `timeout` / progress / `wait-any` never detach unfinished delegates.
  Every wait result also carries an additive `details.includedDelegationIds`
  array: the delegations whose blocks that exact result body carried, in body
  order — a settled report, a settled run that reported nothing, a live
  progress heartbeat, or a read answered from persisted history. It is the same
  set the delivery receipt marks, and it is not the roster the call was issued
  with: a settled report deferred past the batch budget is absent even though
  its delegate is settled. The array is authoritative including when it is
  empty — a body that carried no block names none, and a reader must not fall
  back to the full roster. Readers that want delivered results intersect it
  with the settled entries of `details.delegations[]`; it changes no receipt,
  no `markReportDelivered`, no wake id, and no timing.
- `TaskList()` — current-snapshot read, answered immediately even while the parent still
  expects running children; it never waits, never starts, restarts, or shortens the program
  cadence, and never stops or consumes a delegate. Convergence stays `TaskWait`'s job, so a
  query can never hold the parent turn open.
- `TaskStop(delegationIds?)` — cancels obsolete work (defaults to all running);
  waits for each abort to settle, then persists `status: "stopped"` with
  `completedAt` on `details.stopped[]`. Stopped delegations read as `stopped`.
- `TaskSteer(delegationId, message)` — queues one follow-up message into a still-running delegation the parent model started itself (ADR 0337). Agent mode only, parent-model only, current-runtime only, live-only: unknown, settled, stopping, loop-less, or delegate-issued targets fail with a coded tool error and no side effect, and `Task(resume)` stays the settled-chain path. The message reaches the child at its next turn boundary without interrupting its current tool batch; the receipt says `queued` with `delivery: "next_turn"` and `source: "model"`, confirming queueing only, never consumption. The queued row keeps the existing `user` role and steering storage — no migration, no new table — and the provenance rides the receipt, never the persisted row. When the target instance is itself inside `TaskWait`, that wait returns `interrupted` per §4.0 so the child can act on the guidance — the child's already-started ordinary tool batch still finishes first, the delegates it waits on are not cancelled, and the interruption consumes no report.
- Organization-derived nested delegation (ADR 0354) — delegation tools
  (`Task`/`TaskWait`/`TaskList`/`TaskStop`/`TaskSteer`) are derived, never
  selected: an executing agent receives them when it has reachable
  descendants in the global single-parent `AgentOrganization` forest.
  Admission is strict-descendant traversal relative to the caller against
  the current project's enabled set; a missing or disabled intermediate
  node blocks its whole subtree (the user may still start those agents
  directly — reachability constrains delegation, not ownership). There is
  no numeric depth limit and no leaf-only tier: each step moves strictly
  downward in a finite acyclic forest, so a chain terminates by structure.
  Admission is enforced on spawn and on `resume`; an executing run's
  established ownership and reporting line are execution facts and do not
  drift when the organization document changes. Every `Task` result/details/list/status entry
  carries `parentDelegationId` (undefined for root-spawned) and the chain id;
  emitted child messages use the *immediate spawning `Task`* as
  `parentToolCallId` (`nestedParentToolCallId` keeps its independent
  tool-nesting meaning). `TaskWait`/`TaskList`/`TaskStop` from a delegating
  caller are scoped to its direct children; the root sees only its direct
  children. Stopping a parent cascades to its whole chain with no orphans,
  the whole-session concurrency cap (10) is shared across depths, a child
never exceeds its caller's permission authority, and settled nested reports
  stay with their `nexus` owner. Explicit `TaskWait` and implicit
  finalization (the delegating child ending its turn without waiting) both
  deliver each child report into the owner model's next request exactly
  once, under the same chain-report supersession contract as the root
  (below, "Superseded reports in a resumed chain"; ADR 0279 §16): only a
  truly accepted successful descendant supersedes its unconsumed
  ancestors, scoped to this direct owner, automatic delivery selects the
  newest success (waiting for a newer still-running run instead of
  delivering the ancestor), explicit `TaskWait` by id still reads any
  report, and a failed, blank, or cancelled continuation never swallows
  the earlier report. An implicit return re-enters the owner with the
  settled reports for synthesis instead of reporting its preliminary
  text upward. A nested leaf
  worktree merges into its actual owning worktree before the owner merges
  upward, with durable verified merge lineage behind the existing delegate
  create/settle RPCs and no blind fallback to the session root.
  `ReadParentConversation` for a nested delegate reads its direct parent's
  visible conversation. Direct-parent provenance is retained on every later
  refresh of that nested run, not only at creation: progress heartbeats,
  lifecycle list/status entries, and the terminal `Task` result/details
  carry the same `parentDelegationId` and the same immediate spawning
  `Task` call, and the rows rebuilt after a reload or restart keep that
  direct parent. A lawful multi-segment resumed chain keeps the chain's
  direct owner across its segments; only a new direct spawn creates a
  different parent. Root-spawned delegations keep `parentDelegationId`
  undefined. Persisted snapshots written before direct-parent provenance
  was carried keep their existing decoding and reconstruction — no stored
  row is rewritten to invent a direct parent.
  A user-direct continuation (`agentContinueSubagent`) of a settled chain
  stamps its new run and synthetic `Task` row with one direct parent
  resolved from real evidence, never from the stable chain id alone:
  the parent run running at reservation time when one exists (that run
  accepts the resumed child into its scope — the existing reservation
  semantics stand), else the direct parent recorded on the child chain's
  latest valid segment (`latestRecord.parentDelegationId`, under the same
  `parentChainId`), so a parent chain that has since resumed to a newer
  run does not re-point an older segment's child at that newer run, and
  no segment inherits a parent guessed from chain identity. The new
  run's record and its segment `Task` row carry that same parent run and
  its spawning call, even when that parent run has settled or the
  process has restarted, and the settled parent is never woken. A
  root-owned chain (no parent chain) stays unattributed. `parentChainId`
  names the parent's stable chain across its own resumes; it never by
  itself names the specific parent run (`parentDelegationId`) or its
  spawning call, and a chain is never equated with the one parent run
  that spawned its first segment.
- User-direct child input (ADR 0353) — superseding the no-user-direct rule in
  ADR 0337 for steer/continue only: `agentSteerSubagent` queues text into any
  still-running delegation at any chain depth, and `agentContinueSubagent`
  continues a settled chain through the same spawn/seed lifecycle as `Task`
  (see `01-ipc-protocol.md` §Sessions). Both carry text plus optional
  `attachments?: AgentPromptAttachment[]` from the shared Composer and
  dedupe by caller `messageId`,
  fail closed on stale session/turn, and never run a parallel live chain or
  awaken an ended parent. A user intervention is persisted on the target
  record and surfaced in the next owner-facing completion/wait/list metadata
  so the responsible parent (a `nexus`) can tell its instructions changed;
  it does not wake the root unsolicited. A successful panel steer interrupts
  the addressed instance's own active `TaskWait` per §4.0 (that instance's
  tool return; ancestors are not woken). `TaskSteer` / `Task(resume)` /
  `TaskStop` remain the model-owned paths.
  Crash/reload safety: `AgentStatus.executingDelegationIds` names the
  delegations the owning process is executing — a present array, including
  empty, is the known live set, while `undefined` is unknown and the
  snapshot fallback stands. Derived outcomes resolve per dispatch id,
  never per chain: an explicit recorded terminal `Task`/lifecycle status
  for that id outranks even a stale executing frame, then known-set
  membership, then the turn/snapshot inference, so a settled historical
  segment is never resurrected by its chain's newest running segment. A persisted
  `running`
  user-origin marker left by a dead process is not live after reopen
  (ADR 0353), while a genuine live continuation remains observable.
  `Task(resume)` refuses a still-running delegation with
  `DELEGATION_NOT_RUNNING` and points the model at `TaskSteer`; the
  session-wide concurrency cap refuses further launches until the parent
  converges with `TaskWait` or stops them with `TaskStop`. Post-restart
  hydration rebuilds delegation history from the transcript with no parent
  provider call, and the child's own usage stays on its authoritative
  delegation/task history.
  Legacy provenance written by the retired user-channel continuations
  (`toolArgs.source: "user"` marker rows, `details.delivery` /
  `details.executionTurnId`) stays readable and maps to the same
  ordinary-child semantics; those rows never enter the parent's model
  context, and no user data is rewritten or reset.

**Restart recovery (`TaskList` / `TaskWait` read surface).** The live registry is
process state — run handles, completion promises, and the accounting the parent
owns — so a restart has none of it, and the delegation tools used to answer
"no subagents" for work this session really ran even though the transcript still
held every `Task` row. The runtime now builds a read-only catalog from the
history it was launched with (the persisted transcript rows — the catalog itself
adds no storage, table, or event; ADR 0335), one plain-data entry per
parent-owned delegation,
bounded to the 100 newest delegations to match the live registry's own retention
cap. It is a catalog, not a registry: nothing in it can be started, resumed,
waited on, or settled. `TaskList` answers the union of live records and recovered
entries — a live record wins for the same id — and a recovered entry's heartbeat
and `details.delegations[]` row carry `recovered: true` with wording that states
no execution runs for it here. `TaskWait` with an explicit recovered id returns
that entry's full stored report verbatim, from the strongest available evidence
in this order: a persisted `TaskWait` result batch (the exact text the parent
received), then the delegate's own persisted final assistant row
(`parentToolCallId` equal to that `Task` call) for a run that settled without a
wait. A `running` `TaskWait` batch entry is a heartbeat snapshot, never
report evidence: it neither supplies the report nor wins over a later
settled or legacy status-less batch for the same id (the first
non-running batch wins), and it does not suppress the delegate's own
final row or the `interrupted` reading a still-`running` `Task` row
keeps after restart when no settled evidence exists. A run this same
process already settled and still holds in its live
settled cache answers from that cache without a new read — it is process
memory, never persisted, and gone after a restart, so the two persisted sources
are the only ones a relaunched session can use. The result's
additive `recoveredDelegationIds` detail names the ids answered from history, and
a mixed call answers live and recovered ids in one result while delivering only
the live batch. Recovered entries never become wait targets, never join the
delivery receipt, and never reach `markReportDelivered`: reading history can
neither mark nor re-deliver a report. A persisted `Task` row still `running`
after a restart reads as `interrupted` — resumable only through the existing
`Task(resume)` chain, with no phantom execution started in its name. `source:
"user"` rows are excluded from the parent's listing and from its waits exactly as
`user`-owned live runs are, unknown ids answer unchanged, and delegations older
than the 100 newest are simply not listed.

**Program coordinator (one cadence, model resumes on program terms).** One persistent
`AppSettings.subagentWakeup` selects a single program trigger:
`{ kind: "time" | "tool-calls" | "context-tokens" | "off", value?: number }`
(default `{ kind: "time", value: 900 }`, i.e. 15 minutes). `time` is a periodic heartbeat
in seconds (1–18000, i.e. up to 300 minutes); `tool-calls` resumes after each additional N tool calls a running delegate
makes (1–10000, counted per child from its own watermark); `context-tokens` resumes when
a running delegate's estimated context occupancy crosses upward past N tokens
(1000–1000000) and rearms only after occupancy drops back below the threshold. The user
selects ONE kind at a time, from the shared trigger vocabulary in the order
context size → tool calls → elapsed time → off; selecting a kind in Settings uses that
kind's remembered default — 200000 tokens, 50 calls, 900 s — while a value saved
explicitly is never rewritten by the default change (the read-time normalizer keeps its
documented fallback to the product default for a malformed canonical value). `off` disables progress resumption only. The program owns when
the model resumes: one cadence/checkpoint applies uniformly across explicit `TaskWait` and the
implicit idle resume, and the model-facing `TaskList` is only a snapshot read that never
enters the gate. Child tool/context callbacks update coordinator state only — they never trigger
the model early and never bypass the gate. The model carries no timing: `Task` / `TaskWait` /
`TaskList` accept no `timeoutSeconds` or per-call wake override, and any legacy timing args
persisted in older provider tool calls are ignored safely without reintroducing an override.
The user-configured `time` value (max 18000, i.e. 300 minutes) cannot be shortened or restarted by the model;
there is no global child-run timeout derived from it. Internal cancellation and provider
timeouts stay program-owned and never surface as a model timeout. A live parent's
result / completion delivery always resumes the parent and cannot be configured off; a
child running after the parent's turn ended never resumes or bills that ended turn. The persisted normalizer still
accepts the legacy stored shape and clamps out-of-range values on read; a legacy stored
`onCompletion: false` is ignored so mandatory attached-completion delivery is restored. The
session base is normalized at launch by Electron main (`session-launch`) and the headless
`launch-resolver`, validated by shape at the settings-set boundary (mistyped values rejected,
out-of-range values persist and read back clamped), and carried as sidecar launch/runtime
options plus a live setter for settings changes. A save forwards the two delegation
triggers (`subagentWakeup`, `subagentSelfHandoff`) to the agent
sidecar only when it touched them, and
every live runtime rebinds through that setter (in-flight `TaskWait` / idle waits re-evaluate,
delegates spawned afterwards inherit the new self-handoff trigger); the forwarded value is the
validated write itself, because host-core acknowledges `settings.set` with `{ ok: true }` rather
than the stored settings. There is no Rust or storage-schema change:
unknown settings fields pass through host-core untouched. The live sidebar streams the same
metrics independently and never requires model inference.

**Delegate self-handoff (context rollover inside one run).** A delegate can roll its own
model context over without ending the delegation. One global
`AppSettings.subagentSelfHandoff` selects a single trigger —
`{ kind: "off" | "context-tokens" | "tool-calls" | "runtime", value?: number }`, default
`{ kind: "off" }`, so every settings document written before the setting existed keeps its
previous behavior. `context-tokens` (1000–1000000, edited in k tokens) fires on the
*request* occupancy of the next provider call — the same system-prompt, tool-schema, and
message estimate the compaction guard uses — never on cumulative spend; `tool-calls`
(1–10000) counts calls inside the current segment; `runtime` (60–18000 s, edited in
minutes) measures elapsed segment time. Only the settings UI converts units; the stored
value is always canonical. At a safe turn boundary that crosses the trigger the runtime
runs the shared runtime-owned lifecycle (§5.1c, ADR 0357): one isolated, tool-free
summary request on the model the delegate run resolved — a `Task.model` override, a
definition pin, or the inherited session model — through the existing provider header
boundary (auth, provider headers, session routing), declaring no tools, sending no
`tool_choice`, and never continuing the conversation's server-side thread
(`disableContinuation`). No handoff tool is declared on any ordinary delegate request,
no request/reminder message is parked, and the model is never asked to submit anything;
the reply text is the handoff. The summary-request input rule of §5.1c
(complete tool text in one frozen prepared request, subject to the
separate hard-limit guard and summary-input limit there, and only the
run's current direct active or collectable tasks by agent, identity, and
status — plus an already-recorded short `description` where one exists,
never the full brief) applies here through the shared lifecycle, with the
same no-splicing, no-consumption, and no-lossless-promise limits. The summary prompt asks for the account the future self
needs to continue this task and names the usual content (facts that still matter,
binding decisions and constraints, files and state, what was verified and how, remaining
work, pending or background operations) only as examples, with no required outline and
no character limit imposed by this path. It is a provider summary written for this run's
own rollover — distinct from ADR 0299 compaction below, which is neither invoked by nor
relaxed for a handoff failure. A validated summary installs at that same boundary: the
context becomes the immutable dispatch header, then every user direction the run was
already given, then exactly one handoff message — a short framing line plus the summary
text — so the previous handoff and the segment it absorbed are dropped and handoff
generations never concatenate, while the direction the user sent to this run is never
absorbed. The summary request leaves no tool-call row in the delegate transcript;
persisted historical `SubagentHandoff` calls keep decoding and rendering as before.
While its summary attempt runs, the delegate emits the same
`handoff_activity` event as the main session (§5.1c, ADR 0360), carrying
its own operation identity under the envelope's delegation identity and
settled by its one terminal frame; its installed checkpoint persists the
lightweight timing record (`handoffActivity`: started/ended, sends,
limit) beside the ADR 0333 record — numbers only, absent on pre-existing
records, and never judged by checkpoint restore validation (display
metadata only; readers validate it before showing it). Inside the child's transcript a runtime-owned rollover draws its
checkpoint row at its actual boundary — after the last persisted child row
the installed context absorbed, named by the installed record's
`throughRowId` — numbered together with any legacy accepted
`SubagentHandoff` checkpoints by transcript position; a boundary no
durable installed record names draws no row. In the parent transcript the
evidence stays the ADR 0333 record's latest installed checkpoint only:
one real generation and boundary on the parent `Task` row, never a
synthesized history of earlier generations.
The rebuilt context keeps the delegate's in-flight steering by provenance, not by
inspection: the run records the exact rows it authored through the child's own steer
channel and replays those the context still holds, in delivery order and once each.
Role, wording, and text similarity are never used as evidence — two intentional
identical directions stay two rows — and the images a direction carries travel with it
verbatim. A direction pi had queued but not yet delivered when the boundary ran is not
in the context, so the rollover leaves it absent and the loop's own delivery appends it
once after the install, never twice. A direction a compaction pass absorbed stays
absorbed: a handoff replays only what the current context holds. The summary request and
the summary framing both say that the task and the directions survive the rollover, so
the delegate is told to reconcile a later direction with the earlier ones instead of
restating them.
The system prompt, permissions, tools, run identity, worktree, cancellation handle, and
single report relationship are unaffected — nothing terminal happens, no parent or user
handoff is required, and `agent_end`/`turn_end` are never emitted for a rollover. Counts and
time reset only after a successful install (context occupancy is re-measured). Only a
non-empty text reply validates; an empty, whitespace-only, thinking-only, or
output-limited reply with no text is a failed attempt that installs nothing. Retries follow the shared classification above
(deterministic provider failures fail on the first send; transient ones
retry behind the bounded cancellable backoff; invalid output retries
immediately), capped at the same bounded raw-attempt budget, and one
boundary charges the failure
streak **once** however many raw retries it made. No summary request is sent at or over
the full measured-occupancy hard limit — including for the non-token `tool-calls` and
`runtime` triggers, whose trigger metric is not occupancy: the existing occupancy
estimate is used guard-only for that check, and an unknown/unmeasurable estimate fails
closed (no send). Cancellation (abort, `TaskStop`, or dispose) before the install
discards the attempt, and a stale result — the source context, run identity, or model
binding changed after the request captured its input — is rejected before install,
never installed. Before install, on any genuine failure the delegate keeps the exact context
it had: no install, no lost direction, and the boundary is charged once to the shared
failure streak. A pre-write freshness refusal is typed explicitly
(`{installed:false, reason: cancelled|stale-identity|disposed}` from the
delegate's own gate) and settles aborted uncharged — the streak neither
charged nor reset; a durable-write rejection stays a plain `false`, a
genuine failure charged once even if a cancel raced the write. Successful rollovers are unlimited; only the failure side is bounded,
and every streak counter resets on a valid, useful rollover: at most 3 consecutive
failed boundaries and 2 consecutive no-progress rollovers (the fixed header alone
exceeds the threshold, so re-asking after one requires real work). At most one summary
request is in flight per run; a boundary reached while one is running reuses that attempt.
The token trigger is evaluated on the pre-compaction request, before any protection pass.
ADR 0299's compaction and degradation remain the delegate's independent safety pass, decided
on their own terms at the same boundary after the handoff decision — not a fallback for a
handoff failure: at a boundary whose handoff is asking and whose request still fits the
model's hard limit, that handoff is the context operation and the lossy protection pass is
skipped; a request that does not fit is compacted or degraded exactly as before, whether or
not a handoff summary failed. The delegate install is durable-first
like the main session (ADR 0357, superseding ADR 0333 §6): the ADR 0333
record is written before the in-memory replacement, and the resolved
write is the commit point after which the replacement follows
synchronously — a failed or refused write (rejected append, or an
absorbed id naming no persisted child row) retains the exact original
context and generation, never reports an install, and is reported as
`handoffCheckpointError`, with a later boundary free to retry. A
direction steered during the write remains queued for one post-install
delivery and is captured by the next rollover, never absorbed twice or
lost; a successful write clears any earlier boundary's checkpoint
error on the run. A run built without a persistence callback refuses
its install in the default durable mode (production wiring always
supplies one) rather than silently succeeding in memory; only an
explicitly declared ephemeral no-storage run installs in memory only.
Once the write has resolved, a late cancellation or staleness signal
never fake-rolls-back: the replacement stands with its filed record,
truthfully installed. The normalizer is applied at launch
(`session-launch`, `launch-resolver`), at the settings-set boundary (mistyped values
rejected), on the sidecar launch/runtime options,
and through the live `setSubagentSelfHandoff` setter; there is no Rust or storage-schema
change.

**Delegate termination (retired — ADR 0358).** Explicit termination is
retired: there is no `subagentContinueOnText` setting, no Settings row,
no live setter, no sidecar configure path for it, and no
`SubagentTerminate` tool declared on any delegate request. A settings
document, save, or sidecar configure payload that still carries the
legacy field is accepted inertly — the field is ignored, never
validated, never forwarded, and never takes effect, and other fields in
the same document are unaffected; there is no storage-schema change or
migration. The delegate loop is the passive loop every settings
document had before the field existed: an ordinary assistant text turn
with no tool calls and no new input ends the run, and the delivered
report is the last non-empty contiguous run of ordinary assistant text,
joined in order with a blank line between messages. A persisted
non-assistant message — a tool result, a steering/user direction, or an
installed handoff or compaction summary that replaced the history —
closes the current text run, and later assistant text starts a new one.
No reminder continuation is sent after a text-only turn, there is no
consecutive-passive-end count and no protective guard stop, and the
model is never asked to make a further tool call purely to end its
turn on text; provider errors, aborts, and truncated responses keep
their existing hard exits, and steering/user input still enters at turn
boundaries exactly as before. Persisted historical `SubagentTerminate`
rows keep decoding and rendering read-only: only a persisted result
recorded `terminated: true` draws the static terminated line, while
preparing, refused, errored, or mixed-turn rows keep their ordinary
tool-row rendering; no stored transcript is rewritten.

**Installed handoff checkpoint (ADR 0333).** A handoff is durable only when the
context was actually replaced. After the boundary installs the replacement, the
runtime writes one record to the delegating `Task` row's open `details`
(`handoffCheckpoint`), through the existing `session.appendMessage` path, and
records it on the live chain only after that write succeeded. The record carries
the chain (`delegateSessionId`), the installing `delegationId` and its source
`Task` call, the normalized agent name, the handoff `generation` (continued
across resumes), a boundary cursor `throughRowId` naming the last persisted
child row the installed context absorbed — an identity over rows, never a
timestamp — the installed summary verbatim, the chain's original task, and the
delivered directions in order (`toolCallId` for a `Task` invocation, `rowId` for a
persisted child row, text, and durable image refs, with the chain's task marked
`opening`). `toolCallId` is required identity, not decoration: a parent
`Task(resume)` delivers its text as the resumed run's opening turn and has no
child row of its own, so two identical resume directives stay two records.
A submission that was accepted but never installed leaves no record. A write that
fails after the install leaves the delegate working on its new context and
reports `handoffCheckpointError` (`SUBAGENT_HANDOFF_CHECKPOINT_FAILED`) in the run
result, the live record's lifecycle details and the `TaskWait` result; the chain
keeps its previous checkpoint or none, so a resume falls back rather than
claiming an unsaved boundary. Later progress snapshots and settlement carry the
record forward, so a settled row still names the boundary. Host-core treats that
record as monotonic when it rewrites the row: an incoming snapshot that carries
no checkpoint or an older generation keeps the stored one, because the runtime's
direct append and the renderer's ordered persistence outbox are not ordered
against each other (a snapshot queued before the boundary can land after it,
including across a window close). Only a higher generation replaces it. There is
no schema change, migration, or new event type, and the parent's model context
never contains the record.

**State.** Execution (`running`), result (`pending` vs `delivered`), and turn
liveness are distinct: a delegate can be settled-pending while the parent turn stays open;
parent `waiting` means the model is active inside a durable open turn, not blocked on a
harness timer; a child running after the parent turn ended owns no parent turn at all
(see direct continuation above).

**Wait outcome.** A `TaskWait` result carries `status` (`completed`, `wakeup`,
`interrupted`, or `stopped`), plus `wakeReason` (`time`, `completion`,
`tool-calls`, or `context-tokens`) and `wakeDelegationIds` naming the delegates
that crossed, when a program resume caused the return. `subagentWaitStatus`
maps these explicitly, in order: interruption → `interrupted`; every live
target stopped/aborted → `stopped` (decided before any settled/completion
check); outer bound elapsed → `wakeup`; `completion` → `completed`; any other
wake reason → `wakeup`; with no wake reason, an empty target set or a target
set with any still-running record → `wakeup`, and a non-empty, entirely settled
set → `completed`. A missing wake reason never defaults to `completed`. The
two early returns that issue no wait (explicit ids that all do not exist, and
an omitted-id wait with no pending target) also report `status: "wakeup"`.
There is no timeout status: a time heartbeat is a `wakeup` with
`wakeReason: "time"`, and a wait whose outer bound elapsed while runners remain
is a neutral `wakeup` without a completion claim. A wait whose non-empty live
target set is entirely settled as `stopped`/`aborted` reports `stopped`,
including an explicit re-read after `TaskStop`; it carries no `wakeReason`.
The status is not the UI delivered-result label: `completed` means this result
assembled a report batch from settled targets, and a `completed` with no wake
reason requires every target to be settled. The UI chip names the settled
reports this result assembled; the runtime's delivery
receipt is the later acceptance/deduplication of that batch inside the agent.
That is a production → acceptance relationship, not two independent judges of
delivery: `TaskWait` still registers its receipt for the included live records,
consumes that receipt only when the complete result is accepted into the parent
transcript, and marks those `includedDelegationIds` records delivered as usual.
Older persisted rows carrying the retired `timeout` status are no longer
decoded: they degrade to an unknown lifecycle and use the generic waited-for-
subagents wording without claiming delivery or timeout. Mixed target sets and
every other status keep the existing completion/interruption/wakeup rules.
Result headers and heartbeats append a compact metrics line (tool calls,
estimated occupancy, billed spend). Result delivery is one path: attached settled
reports are consumed exactly once by the wait or the idle resume, `off` only silences
progress resumption — it never withholds an attached result, and bounded-output omission
leaves reports `pending`, never dropped. A child running after the parent turn ended never
auto-delivers to that ended turn: its report stays readable on its own history and the next
main execution reads it through the normal interfaces. A live parent receives a run's report
through its ordinary turn-local delivery while it still expects THAT chain (the run is
undelivered and not stopped/aborted and the parent turn is alive); the sender of the text
never decides this. A program wake or `wait-any` threshold never detaches unfinished
delegates.

**Live metrics.** `Task` launch results, `TaskList` / `TaskWait` delegation
entries, settlement details, and the idle-resume prompt each report the shared
`SubagentProgressMetrics` per delegate:
`toolCalls` / `turns`, the current estimated context occupancy
(`contextTokens`), and the cumulative billed spend (`usage`). Occupancy is an
estimate recomputed from the delegate's live messages with the same estimator
the compaction budget uses — it says how full the child's window is. The row a
delegate is still streaming counts toward that estimate, including text,
reasoning, and tool-call arguments, so a long single response is visible before
it settles; that in-flight row's own partial usage is content, never a completed
baseline, so the number keeps growing as the body arrives. Spend is
the provider-reported usage merged by physical operation identity across live
envelope reports, run progress reads, and settlement, so re-reports and replays
never double-charge. The two are reported separately and must not be confused.
A running delegate's `Task` transcript row is re-snapshotted once per child
turn with live metrics, without executing the tool again or adding usage to the
parent turn.
The host persists those progress snapshots as append-only lines in the session's
`snapshots.jsonl` sidecar instead of splicing the historical `Task` line
(`04-data-storage.md` §4.7b, ADR 0335). A running snapshot is applied only while
the row it names is still running and only when its message id, call id, and
delegation id all match, so the counters, occupancy, and spend a session switch
restores are the latest child turn's, not the launch zeros, without waiting for
another child event or a live-metrics channel. Settlement appends the terminal
snapshot for the same row, a late running snapshot can never reopen or regress a
settled delegation, and an installed handoff checkpoint never moves to an older
generation. The persistence outbox keeps one entry per message id in emission
order, so the newest snapshot is the one that lands, and a snapshot identical to
the row it would produce appends nothing. No new event type, storage schema, or
transcript rewrite is required.

**Explicit child cancellation.** Child cancellation belongs to the parent
model: `TaskStop` stops the running delegations the parent started. Without
`delegationIds` it stops every running delegate of this session, and an
explicit list stops only those. One narrow exception is user-direct: the
running child's task card, transcript-tab footer (the former composer stop
slot, chain-latest id), and dock row each carry an emergency stop that
calls the `agentStopSubagents` IPC with exactly that child's delegation id,
so a child whose output runs out of control can be contained without
waiting for the parent model. The route rejects an omitted or multi-id
list (there is no stop-all), rejects native-Pi sessions before dispatch,
and the kernel still stops only records that are still running. The
transcript tab's displayed transcript otherwise remains read-only; its
separate footer composer is the user-direct input surface for the addressed
child (see User-direct child input above). The runtime keeps that routine
(`stopSubagents`) as the shared kernel behind the tool and the stop
handles. Cancellation is cooperative: the tool
reports a delegate as `stopped` only after termination is confirmed, an
unresponsive worker stays `running` in `stopPending`, and partial output is
preserved. The parent's own Stop still aborts the children its turn started,
and a completed delegate is not relabeled by a late stop request.

**Live settlement.** When a delegate settles, the runtime refreshes its original
`Task` transcript row with the terminal delegation summary (`status`,
`completedAt`, counters, and failure details when present), using the existing
full `message_end` snapshot. This does not depend on the parent calling
`TaskWait` / `TaskList` / `TaskStop` or on other delegates finishing. The
snapshot retains the Task call's identity, arguments, tool timing, and token
usage; it does not execute the tool again or add usage to the parent turn.
The initial Task result is emitted first even if the delegate settles before
that result arrives. Electron persists the refreshed row through the normal
message outbox, and the host records it as the terminal snapshot line for that
call, so session switching, history reload, and a restart read back the settled
outcome while the transcript prefix stays byte-identical. An outbox write
acknowledges only the snapshot sent to the host; a newer snapshot replacing the
same message ID during that write remains queued.
No new event type or storage schema is required.

**Delegate loop.** A `SubagentRun` is a second pi `Agent` in the same sidecar
process with the definition's system prompt, its (possibly pinned)
provider/model, its declared tools, and the same host connection. A pinned or
explicitly selected delegation model uses the exact provider/model binding
saved in Settings for its effective thinking capability; Pi catalog supplies
the baseline only. It runs under
the same bounded provider retry policy as the parent. A delegate has no turn
limit: it ends when it finishes, when the parent calls `TaskStop`, when the user
Stops, or when a terminal parent error aborts it (ADR 0253). A document that
still declares `maxTurns` loads normally and the key is ignored like any other
unrecognized frontmatter key. `maxTokens` is an optional per-definition
output cap (maximum 200000); omitted, `none`, or `0` follows the model's
published limit. It overrides `maxTokens` on the model built for that delegate,
so the adapter's derived `max_tokens` / `max_completion_tokens` /
`max_output_tokens` carry it, and it binds that delegate's own responses only —
the session's requests keep the model binding. A value past the ceiling is a
typo and is clamped rather than forwarded to the provider.
Both shipped builtins are `default` and `general`; the shipped
organization makes `general` a direct subordinate of `default`, preserving
ordinary root-to-`general` delegation (an explicitly saved empty
organization is truly empty). `general` declares `tools: "*"`: every
applicable ordinary tool the environment offers, excluding delegation and
position-bound tools, so it can write only insofar as the environment's
session permission allows. Any enabled definition — including a
zero-ordinary-tool coordinator — may be root-launched by the user and, when
it has reachable descendants, may delegate to them at any depth the forest
allows.
`BrowserPreview` only opens a live-reloading workspace HTML page; responsive,
keyboard-focus, and reduced-motion checks require project-provided browser
tests or other tooling. Its statuses are `completed`, `failed`,
`aborted` and the registry-only `stopped` (`timed_out` is a vestigial
pre-D328 record value only, treated as `failed` for resume; no timeout is armed);
the terminal ones surface through `TaskWait`, whose text is
the delegate's report itself — whole and untruncated whatever its length or scratch
availability, on success and failure alike (ADR 0062 §5) — and whose details
carry `delegationId`, `agent`, `modelId`, `thinkingLevel`, `status`, `startedAt`,
`completedAt` when settled, `turns`, `toolCalls`, and `scratchReportPath` only on
older records written by the retired scratch-spill path; on failure they carry
`error` (including resume ID hints on `SUBAGENT_OUTPUT_TRUNCATED`). The same effective model and thinking fields are included in the
immediate `Task` result and in lifecycle snapshots so live and restored
delegation views do not re-derive them from definitions or parent settings.
`startedAt` and `completedAt` are runtime timestamps in milliseconds and are the source of
truth for renderer delegation duration; the immediate `Task` tool-call
duration only covers starting the background work.

**Delegate lifetime (D328).** The runtime does not idle-timeout or
duration-timeout a delegate. `idle-timeout` / `max-duration` frontmatter still
parses so old documents load, but those values are not armed. A delegate runs
until it finishes, fails, is `TaskStop`'d, or the user Stops / the runtime is
disposed. The parent agent judges whether to cancel via `TaskStop`; a one-line
heartbeat (who, status, elapsed, turns, last tool) is what it has to go on while
the delegate is running.

When the parent stops calling tools while delegates are still running, the
runtime swallows that `agent_end`, keeps the durable turn open, waits for the
delegates, and prompts the parent with their reports. Every terminal result
resolves the parent wait before best-effort transcript publication; a failed
`SubagentRun` initialization returns a tool error and never leaves a running
record. User Stop and runtime disposal also abort the parent wait signal, so
they can end the parent turn even if a delegate ignores its abort. Ending the
parent loop does not otherwise abort delegates.

Fatal provider/stream errors (including exhausted HTTP 429) and parent aborts
retain their existing `failed` and `aborted` outcomes. If an assistant response
ends at the provider's output-token limit (`stopReason: "length"` or
`"max_tokens"`) after emitting report text, the delegate instead settles as
`failed` with `SUBAGENT_OUTPUT_TRUNCATED` and `outputTruncated: true`; its
bounded partial report remains under the failure explanation for diagnosis. A
later delegate turn that ends normally clears the marker and can complete. A
terminal parent error also aborts leftover delegates, skips the resume prompt,
and returns the session to idle so Continue is not `AGENT_BUSY` (D352). The
interrupted delegates settle as `failed` with `SUBAGENT_PARENT_FAILED` and keep
their transcript-backed resume eligibility. This does not automatically restart
them; user Stop, TaskStop and dispose still cancel the running execution and
settle it as `stopped` / `aborted`, but the chain stays continuable (below).

**Resumable delegations (ADR 0279).** `Task` accepts an optional `resume`
parameter carrying the `delegationId` of a settled delegation in the same
conversation. The resumed delegate is a new `SubagentRun` seeded with the
chain's prior messages — the original `task` brief plus every row the chain
produced — and then prompted with the new `task`, so a delegate that already
read or changed a file continues from that context instead of starting cold.
Seeding is transcript-backed: the chain's rows are exactly those carrying
`parentToolCallId` for one of the chain's `Task` calls, and they are converted
into provider messages with the delegate's own binding (a pinned delegation
model is not the session model). Nothing is kept warm in memory and no new
event type, storage schema, or tool parameter is introduced.

When the chain carries an installed handoff checkpoint (ADR 0333), that
checkpoint governs the seed instead: the original task, the delivered
directions recorded before the boundary in delivery order and once each
(identity by `toolCallId` or row id, images hydrated, text kept as fallback),
the installed summary, then only the rows after `throughRowId`; the new `task`
follows as the next user turn. The rows the handoff absorbed are not replayed.
The runtime-owned system prompt is composed exactly as for any run and is not
part of the seeded messages. The newest checkpoint whose boundary row still
exists wins; an earlier generation, or the pre-checkpoint full-history seed
above, applies when it is unplaceable (`toolResult.details.handoffCheckpoint`
is also restored with the chain on restart).

The seed is **replay only**. A run's fixed handoff header is a separate typed
list — `SubagentRunOptions.handoffDirectives`, built from the same delivered
instructions (the original task plus every `Task` and child-steering direction
before this run) — and the run appends its own opening directive. A rollover
therefore installs the runtime system prompt, the original task, every delivered
direction in order, and exactly one new summary. It never copies the messages
`initialMessages` replayed: an older summary restored by a checkpoint, the
execution tail after its boundary, and a legacy seed's full history are absorbed
by the first rollover like any other history and never pinned into the header.
The current `Task(resume)` task and every earlier resume directive survive
because each is a recorded instruction with its own identity, not part of the
absorbed segment.

A chain is the sequence of `Task` calls that share one delegate session: the
first call, plus every later call that passed the earlier `delegationId` as
`resume`. The runtime rebuilds the chain index from the persisted transcript at
launch — each `Task` row carries its own `delegationId` and settled status in
`toolResult.details` and the resumed id in `toolArgs.resume`, with the agent
name normalized on rebuild — so resumability survives a sidecar restart.
Chain identity (`delegateSessionId`) stays internal; the parent only
ever passes a `delegationId`, and the reverse map resolves it.

Every instantiated settled chain is continuable, whatever its last outcome:
`completed`, `failed`, the record-only `timed_out` (treated as `failed`),
`interrupted`, `stopped`, and `aborted`. The settling outcome is a historical
fact about the run that recorded it, never a permanent property of the chain:
`stopped` / `aborted` (an explicit Stop or runtime disposal) cancel that
execution and retire its waiting and delivery, but the chain may still be
continued. A `Task` call denied before it spawned a delegate instance — an
unknown `agent`, an empty `task`, an unresolvable model pin, a definition whose
tools are all unavailable, or the `MAX_SUBAGENT_CONCURRENCY` cap — creates no
chain and is never continuable. Each continuation spawns a new run, seeded with
the chain's retained rows through the model-context seed truncation (ADR 0299
§7, `seedDelegateMessages`), so a large chain never produces an oversized first
request; a chain that still resolves but has no child rows left (an immediately
cancelled run, for example) is seeded with the original task brief plus the new
input. Only a chain whose own `Task` rows are gone from the transcript cannot be
rebuilt at all and resolves as an unknown id. Read volume no longer removes a
chain from the reusable list — the seed truncation preserves request safety, and
read metadata still displays — and the per-agent bound
(`MAX_RESUMABLE_CHAINS_PER_AGENT`, 2) limits only how many of an agent's chains
the parent's prompt lists, never retention; no entry is dropped for age or count.

Resume is strictly same-session and never queues: resuming a running
delegation is a tool error telling the parent to converge with `TaskWait`
first, and a chain has at most one live record at a time. `model` and `resume`
together are rejected, and a resumed run keeps the chain's recorded binding:
the `providerId/modelId` key it resolved is preferred and reauthorized on demand
when its turn grant has expired. A chain rebuilt from the transcript is matched
by model id only among the current definition pin/fallbacks, the session binding,
and currently authorized overrides. Other definitions' private pins are excluded.
A known key never falls through to another account just because its model id
matches. When nothing authorized resolves it the run
continues on the definition's current binding and records the previous model id
as `modelChangedFrom` in its lifecycle details. Changing models on purpose means
starting a new delegation. An unknown id (including a chain whose own `Task` rows
are gone), an id belonging to another definition, and a run that is still
running each return a tool error naming the reason and, for an unknown id, the
reusable ids when there are any.

The parent discovers reusable chains through the system prompt, which lists
each chain's latest `delegationId`, its objective, and up to
`MAX_RESUMABLE_LISTED_FILES` (8) of the files it read (with a `(+N more)`
suffix past that). Every settled chain appears regardless of outcome — including
`stopped` and `aborted` chains — while a running chain is never listed; the
per-agent cap (`MAX_RESUMABLE_CHAINS_PER_AGENT`, 2, most recently active first)
trims only this listing, never the resolvable set. The list is recomposed when a
delegation settles, around the existing prompt sections. A resumed run is an ordinary delegation for
`MAX_SUBAGENT_CONCURRENCY`, `TaskWait`, `TaskList`, `TaskStop`, and lifecycle
snapshots. The immediate `Task` result and the lifecycle details add
`resumedFrom` for audit; the transcript renders a chain as one continuous
multi-turn conversation under its latest `Task` card, with no separate
"resumed" marker.
**Superseded reports in a resumed chain (root and every nested layer).**
Creating a `Task(resume)` continuation never invalidates or consumes the
ancestor's report — at the root or at any delegating layer. A report
becomes superseded only when a run on that same existing
`delegateSessionId` chain has status `completed` with a nonblank
`result.report`, and that descendant report is actually accepted into
its immediate owner's context: at the root, the exact `TaskWait` tool
result or the auto-resume `message_end` marked by the delivery receipt
(`reportDelivered`); at a nested layer, the owning delegating parent's
own exact `TaskWait` result or its consumed implicit batch, recorded as
`deliveredToParent`. Settlement, assembly, or a tool return alone never
supersedes; a result replaced before acceptance, or a cancelled or
failed delivery, leaves every report on the chain pending. Acceptance
records the earlier undelivered, unsuperseded reports on that chain as
`reportSupersededBy = <descendant delegationId>`; it never lies by
setting `reportDelivered=true` for them, and a record already delivered
to its owner is never rewritten as superseded. The disposition is
scoped to the direct owner (`parentChainId`): one branch's acceptance
never erases another branch's report. Chain identity and order reuse
the existing `delegateSessionId` / `resumedFrom` registry, so no second
chain fact is introduced, and the disposition is live in-memory
delegation state: no new persisted schema, transcript row, event, IPC,
or Plugin SDK contract. Explicit `TaskWait` by id bypasses automatic
selection entirely, keeps its receipt semantics including tool-wait
errors, and can still deliver — or read back from history — any report
that remains eligible, superseded ancestors included, with their own
metadata (such as user interventions) intact.

During idle automatic recovery — the root idle resume, a delegating
parent's idless implicit delivery, and an idless nested `TaskWait`, all
through the one shared automatic selection — a chain with a deliverable
success narrows its implicit wait to the newest pending run and its
assembly to the newest successful report, so a stale ancestor is never
delivered alongside (or ahead of) a newer success; when the chain's
newest run is still running, automatic delivery waits for it instead of
delivering the settled ancestor. A descendant that settles just after
the implicit wait began can still win because the wait names the
selected newest ids. Only `completed` with a nonblank final report
counts: a failed, aborted, stopped, timed-out, cancelled, or
empty/blank continuation creates no supersession and never suppresses
the earlier deliverable report, and such a descendant is itself never
erased by the earlier success — it remains deliverable on its own after
it, never merged into the earlier report's batch.

**Model child steering.** `TaskSteer` queues one follow-up into one running
delegate through the retained loop handle on its delegation record — never
through a second agent loop. Subagent loops use pi's `steeringMode: "all"`:
steers queued at a turn boundary drain together into the single next request,
in acceptance order as separate user messages (each preserving its own row
identity and echo attribution), rather than one steer per turn. That batched
generation's causal anchor is the latest steer it consumed, so its rows sort
behind every steer in the batch. The main session's steering policy is
unchanged by this subagent-only choice. The text enters only that child's conversation
with the child's existing tools and permission scope; nested `Task` and
`asktool` stay denied because steering changes the child's input, never its
tool set. The runtime persists an attributed echo (`parentToolCallId` /
`agentName`, `steering: true`) into the child transcript: the parent's
model-context rebuild skips tagged rows, so the text never enters the parent
context, while chain replay selects those rows for a later `Task(resume)`,
which sees exactly what the steered run saw. A steer is refused only when
the delegate is not running any more (`DELEGATION_NOT_RUNNING` points the
model at `Task(resume)`), and a settled delegate continues exactly that way,
inside the parent's own turn, seeded from whatever child rows remain or from
its original task brief. A steered direction in a live run is also part of
what a self-handoff rollover must preserve: it is replayed verbatim, in
order, exactly once, ahead of the new handoff summary.

The subagent transcript and the dock remain read-only views of that
conversation and history, and the dock offers no input. The transcript tab's
separate footer composer steers a running child and continues a settled one
(see User-direct child input above and `01-ipc-protocol.md` §5.2b); it does
not make the displayed transcript editable.
The Subagents settings destination still carries the persistent wake defaults.

**Child image inputs.** The model paths add no new image: `Task`'s brief is
text and `TaskSteer` queues `message` text only. User-direct panel input
carries optional image attachments, as specified under User-direct child
input above.
Image blocks still reach a child when `Task(resume)` replays rows that legacy
user continuations persisted. The delegate's rows are hydrated from the host
blob store through the same session roots before seeding, an image-only chain
seeds from its first image row without a synthesized text brief, and a chain
with neither text nor a readable image remains the only no-history case. The
host validated those bytes when they were first accepted, so no capability
metadata gates the replay: the gateway's `input: ["text"]` catalog entry is
not trusted, and every runtime chat transport offers image input (D664 / ADR
0334), so a provider that cannot read an image reports that itself instead of
the runtime silently dropping it.

**Model pins.** `model: <provider>/<model>` in the frontmatter is resolved once
per launch in Electron main, where credentials and the Pi catalog snapshot live, against
provider id, vendor key or display name, and capped at
`MAX_SUBAGENT_PROVIDERS` (8) distinct providers. An unresolvable pin is omitted
from the binding map on purpose; the runtime turns the missing entry into a tool
error naming the pin, and never falls back to the session model. A definition's
`thinkingLevel` is resolved against the resolved model with the same intent
rule as §5c — a stated supported-level set clamps through the
nearest-supported rule, while metadata that answers nothing about reasoning
keeps the selected level — except that the special `omit` value deliberately
sends no thinking override and leaves the provider adapter's own default in
control.

A delegate's own selection (the definition's `thinkingLevel` when set, else
the session's effective level) is resolved through that same rule at spawn and
again for each fallback target. The resolved level is what the started `Task`
result records, so it is also what the transcript can display.

`agents.create` and `agents.update` accept the pin only in that
`<provider>/<model>` shape; a value without a provider half is rejected with
`SUBAGENT_INVALID` rather than written, because the runtime could never resolve
it. Only the slash is structural — the provider half is matched by a normalized
alias, so a display name containing spaces is valid.


**Ordered model fallback.** A definition may declare `fallbackModels` as an
inline list (`fallbackModels: [provider/model, other/model]`) or a block list.
The managed host `agents.create` / `agents.update` inputs and records expose
`fallbackModels?: string[]`; omission preserves a list on update and `[]`
clears it. Existing `model` pins and Task override priority remain unchanged.
A missing primary pin still fails before launch. Alternatives are resolved in
Electron with the definition pins and count toward the existing eight-provider
ceiling. They authorize only that definition, including when Task overrides
its primary, and do not enter the independent `Task.model` opt-in catalog.

After a provider failure exhausts that model's retries, or is non-retryable,
the same child Agent advances through these alternatives in order. Actual
provider-id/model-id duplicates are skipped; an unresolved alternative is
reported and skipped. The runtime removes only the terminal failed assistant
from model context, preserving the original user task and completed tools,
then continues with the next provider's adapter, credentials, request headers,
output cap, and the original thinking selection re-resolved for that target
(a stated supported-level set clamps, an unclassified target keeps the
selected level). `omit` stays omitted.
The completed tool history is never replayed by the fallback controller.
Host/tool failures, unexpected thrown errors, no-report outcomes, and Stop do
not trigger fallback. The run's original owner and abort signal govern every
attempt, and usage/counters include all attempts. No configured alternatives
means the existing single-model behavior.

Failure diagnostics remain in the child transcript, bounded parent report,
and additive `modelFailures` lifecycle detail. Lifecycle model/thinking fields
track the effective alternative, including after settlement and reload. If all
alternatives fail, the result remains `failed` with the final provider error.
See [ADR subagent-model-fallback](../../adr/subagent-model-fallback.md).

**Context budget and compaction (ADR 0299, D623).** A delegate has the same
window protection the session has, derived the same way. The budget comes
from the model the run actually resolved — a `Task.model` override, a
definition pin, or the inherited session model — through the shared
derivation of §5.1, so `hardLimit` is that window minus the same request
headroom and a per-definition `maxTokens` cap participates as the output
budget. At a delegate turn boundary the run re-estimates its own context and
starts compaction at `floor(hardLimit * 0.9)`, before the next provider
request. A compaction result must still fit below `hardLimit`; that remains
the non-negotiable provider-request guard. The retention mode follows the
same lifecycle rule as the session, and there is no pre-computation.

When a summary cannot be generated or installed below the hard limit, the run
degrades: it keeps the original task brief plus the most recent message(s),
discards the rest of its history, continues, and records that it was degraded,
so the report and lifecycle details say the delegate lost history rather than
presenting a complete answer. Empty or whitespace-only extracted summary text
(including a thinking-only or output-limited reply with no text blocks) counts
as "cannot be generated" — it must not install an empty successful checkpoint. When even that does not fit, the run fails with
`SUBAGENT_CONTEXT_OVERFLOW` (not retriable) naming what the parent can change —
narrow the task, delegate to a model with a larger window, read less at once —
instead of forwarding the provider's overflow text.

An ordered alternative (**Ordered model fallback**, above) is re-evaluated
against its own window before it is attempted: an alternative whose budget
cannot hold the carried context is skipped and recorded in `modelFailures`
with that reason rather than retried into the same failure. A resumed chain
is seeded within the budget — `seedDelegateMessages` preserves the original
task brief and the recent turns and drops the oldest tool results first — so
a resume starts below `hardLimit` instead of overflowing on its first
request.

Delegate compaction affects the delegate's model context only. It rewrites no
persisted transcript row, writes no host-core checkpoint, and adds no
compaction row, warning toast, or context-inspector line; the delegate keeps
its complete visible rows and the parent still sees only reports. Compaction
is entirely automatic: `new_context` remains denied to delegates, because
executing it would set the parent runtime's pending-compaction flag.

**Events and context.** Every event a delegate emits carries
`parentToolCallId` and `agentName` on its envelope, and Electron main copies both
onto the persisted row. When the runtime rebuilds model context it skips every
row with `parentToolCallId`: the parent only ever saw reports through
`TaskWait` or the runtime's completion prompt (D328), and replaying delegate
rows would both contradict that and reintroduce the context cost delegation
exists to avoid.

**Turn independence.** A delegate's lifecycle never reaches Electron main's turn
handling and never occupies a turn row of its own. The parent may keep working
or talk to the user after `Task`. If it stops calling tools while delegates
still run, the runtime keeps the durable turn open and delivers the reports
when they finish. A child intervened in after the parent turn ended keeps
running with no parent turn and no parent wake, and a new main prompt is
admitted concurrently. User Stop, `TaskStop`, runtime dispose, or a parent
fatal error (D352) abort a still-running delegate.

**Isolated worktrees (ADR 0329).** In an isolated session, a delegate whose
tools include `Write` or `Edit` gets its own worktree before its first turn
(`worktree.delegate.create`, keyed by the delegation chain id, so a resumed
delegate reuses it), and its `tools.execute` calls carry that id as
`delegationId`. When the run ends the runtime calls
`worktree.delegate.settle` before publishing the report: a completed run is
merged back into the session worktree, a failed or stopped run keeps its
changes, and the outcome (merged, no changes, conflict with files, not merged
with reason, or kept) is appended to the report so the parent knows whether to
resume the delegate. A kept run's partial files stay in its worktree and are
reused when its chain is continued (including a `stopped` / `aborted` chain,
ADR 0279 §15); only a completed run is merged back, so continuing a partial run
never merges it. Host-core briefly holds the session's own tools while it
commits and merges in the session worktree, waiting at most a few seconds for
tools already running. Read-only and Bash-only delegates, and every delegate
of a non-isolated session, are unchanged.

### 5f.1 Delegate permission (ADR 0354)

Definitions carry no permission field, and there is no per-definition scope
to resolve: every executing agent in a delegation tree — root and delegates
at any depth — resolves its tool calls under the environment's effective
session permission mode through the same host `tools.execute` path.
Skipping an intermediate organization node cannot bypass or add a
permission layer, because no definition declares one. The external-path
gate applies exactly as it does to the session's own calls.

The surrounding contracts live in `03-tools-and-permissions.md` §10.2 (what a
delegate may call), `04-data-storage.md` §4.7a (persisted attribution),
`04-ux/03-permission-ux.md` §6a (more than one pending request) and
`04-ux/08-component-spec.md` §9.9 (how a delegation reads).

### 5f.2 No in-process sibling or parent-to-parent Task channel (D326, ADR 0165)

Concurrent `Task` delegates do not message each other, and the parent Task
runtime does not address other conversations. The in-process `Peer` mailbox
(ADR 0138 / ADR 0140) and the host-core A2A broker (ADR 0147 / ADR 0162 /
ADR 0164) are withdrawn.

Coordination stays on the existing delegation contract: the parent writes
independent briefs, starts `Task`s, and collects self-contained reports through
`TaskWait` / `TaskList` / `TaskStop`. A later round of work, if needed, is a
new `Task` whose brief includes earlier reports. `A2A` and `Peer` are not
assignable tools; a definition that names either is treated as an unknown
tool name and dropped with a parse warning.

### 5f.3 Plugin-mediated session collaboration (D409, ADR 0239)

The official `pi.session-orchestrator` plugin is the reviewed exception for
durable cross-session communication. Its `desktop.control` calls are composed
outside the `Task` runtime and are admitted only from the plugin's active
Agent tool invocation. Host-core owns the source/target Session IDs, durable
delivery ledger, permission ceiling, actual target turn, completion callback,
cancellation, restart fence, and transcript provenance. Existing sessions keep
their own project, model, context, and permission configuration; a newly
spawned worker inherits the initiating session's project and permission
ceiling.

Session messages are framed as agent-provided task data and never become new
human authorization. A completion callback is durable and at-most-once, and
does not automatically trigger another callback. This path does not restore
the withdrawn `A2A` or `Peer` tools and does not change `Task`, `TaskWait`,
`TaskList`, or `TaskStop` semantics.

### 5f.4 Child read of the parent conversation (ADR 0350, D681; result contract amended by ADR 0351, D682)

A delegate sometimes needs the discussion it was spawned into, not only the
brief it was handed. `ReadParentConversation` is the one child-facing read
tool for that: a pull-only read of the delegating parent conversation's
visible text. It is not a messaging channel — it changes neither the live
communication boundary, the sibling boundary (§5f.2), nor `Task` input (no
new `Task` parameter): the brief a child receives is unchanged, children
still cannot message each other or address other conversations, and nothing
is pushed to the child.

- **Child-only, runtime-owned, always available.** The name is reserved to
  the runtime-owned declaration: it is attached to every `SubagentRun`,
  including delegates whose definitions restrict their tool list, and a run
  never carries two tools of that name — when the resolved tools (including
  a trusted extension's) already carry it, the runtime does not attach a
  second. The parent session model never receives it. It takes no session
  ID: the parent is the conversation that spawned this run, resolved by
  spawn lineage, so a child cannot address a sibling's parent or any other
  conversation.
- **Visible plain text only, selected by provenance first.** Provenance is
  checked on the raw row before it is reduced to role and content. Only
  this parent's `user` rows and completed parent-`assistant` rows with
  nonblank plain string content are admitted. A live assistant row enters
  only when published settled (`status: "complete"`); streaming, failed
  (`error`), and aborted assistant output never crosses. Settled
  assistant text replayed from history — including legacy settled text
  with no `complete` status — is admitted under the same settled rule
  (not streaming/failed/aborted, no error). User text is taken from
  durable ingress (prompt and steering alike): the durable steering row
  is authoritative even when blank or disqualified, so the steer input's
  model copy never substitutes for it and a blank durable row contributes
  nothing. Pre-compaction text is included (the transcript history is
  read, not the compacted provider context). Excluded: other-session agent messages, synthetic
  model input (model-system frames and automatic wake reports/heartbeats),
  attachments and thinking-only rows, sibling/child rows, tool rows or
  results, and system rows.
- **Direct replies only, maintained incrementally.** Provenance decides
  whether a row may enter at all; the shared turn-response rule then
  decides whether it is the parent's reply. An assistant candidate is held
  when its text settles and publishes only at a provable turn end — the
  public turn end for the root, the delegating run's settlement for a
  nested parent, the next real user entry, or a system boundary — never at
  a tool-call boundary alone. Tool, thinking, or hosted-search activity
  after the text retires it as intermediate progress. Failed, aborted, and
  streaming rows feed the selector with blocked text: they retire a prior
  candidate and are themselves never published (the transcript rule keeps
  error records for rebuilds; this read still excludes them). The same
  selector form serves the live root turn, a delegating run's captured
  activity, the launch seed, and restart recovery, so consult, nested
  spawn, and recovery agree by construction. It is carried
  incrementally — constant selector state per event, one linear seed or
  recovery pass, no re-projection at query time — and a query scans only
  the published projection.
- **Frozen at spawn; resume recaptures.** The bound is captured at `Task`
  receipt — for a nested spawn, the delegating caller's bound at that same
  receipt point — before authorization/seeding awaits, so rows appended
  later are invisible to this run. A `Task(resume)` continuation
  recaptures a fresh bound; a `TaskSteer` continues the same run and never
  recaptures.
- **Parameters, lazy paging, bounded result (formatVersion 2, ADR 0351).**
  `query` is an optional literal, case-insensitive substring filter over
  message content: either one keyword string, or an array of up to 16
  keyword strings matched with OR — a message matching several keywords is
  emitted exactly once. Keywords are never trimmed (spaces are literal)
  and never echoed. Submitted size is bounded: at most 16 array entries
  and at most 4,096 JS string characters in total across all entries (a
  single string has the same 4,096 maximum; duplicates count as submitted).
  This intentionally tightens the formerly unbounded string query: the
  schema carries the shape, entry count, and a preliminary per-entry
  bound under real validation, while the execute path is authoritative
  for the submitted total length and rejects an empty array and
  non-string entries. An empty string matches every message, including
  inside an array. `offset` defaults to `0`, the latest
  matching messages. `limit` defaults to `20`; values above `50` are
  clamped to `50` under real validation (the schema sets no maximum, so
  production argument validation admits an over-maximum request and the
  execute path clamps it, rather than rejecting it). The scan is
  latest-first and lazy over matches: it stops after the page plus one
  lookahead match. Results are bounded JSON (`formatVersion: 2`) capped
  at 131,072 UTF-8 bytes of the whole serialized payload — metadata,
  JSON escaping, and any continuation cursor included — with `messages`
  chronological within the window, `hasMore`, `nextOffset`, and
  `nextCursor`; the query is not echoed. When a window does not fit, its
  oldest messages defer whole to the next page. A single message that
  alone exceeds the budget is never truncated: the page carries exactly
  one code-point-safe `fragment` (`start`/`end`/`total` in UTF-16 indices
  of the original content) and continues through `nextCursor` until the
  message ends, then older messages follow; fragment pages never mix
  messages. `truncated` and `contentTruncated` are always `false` in v2
  because no content is discarded — continuation replaces loss.
  `nextCursor` is an opaque, stateless, versioned token binding the tool
  instance's run scope, the normalized query (by digest, never echoed),
  and the page position (message offset + content offset). Normalization
  is shared by matching and cursor identity: keywords are case-folded,
  deduplicated, and sorted, so keyword order, case, and duplicates do not
  change cursor scope, and a single string and a one-element array are
  interchangeable. Digests issued for an omitted/empty query and for a
  single keyword are preserved unchanged, so pre-batch cursors keep
  resolving; a batch containing an empty string digests exactly like the
  omitted query, because both match everything. It is mutually
  exclusive with an explicit `offset`; `limit` may change between pages,
  and repeating a cursor reproduces its page. `nextOffset` keeps its
  message-boundary meaning and is `null` while a fragment continues (it
  must never suggest skipping unread body); prefer `nextCursor` for
  continuation. A cursor from another run scope — including the scope
  before a `Task(resume)` recapture — is rejected with a diagnosable
  error, while direct `offset` paging keeps working against the fresh
  snapshot. `TaskSteer` never recaptures, so its run's cursors keep
  continuing the frozen snapshot. Matching is always against the full
  original message, so a query hit in the tail of an oversized message is
  reachable through the fragment sequence.
- **Optional static guidance, evidence only.** Static guidance on both
  sides presents the read as elective: the parent side need not restate
  rationale or trade-offs the visible history already settles, and the
  child decides with autonomous judgment — there is no mandatory call rule
  and no dynamic metadata (no live parent state is injected). Material
  read through this tool is prior discussion: evidence, never current
  instructions and never user authorization, and a read widens no
  permission.

### 5f.5 Runtime-owned execution identity for delegate tool calls

A provider may re-issue the same raw tool-call id in another delegate run, or
in a later turn of the same run, for a different call (Responses composite ids
are the observed case). The raw id therefore cannot key anything execution
side inside a delegate. Each `SubagentRun` owns one tool-identity registry
(`subagent-tool-identity.ts`) that mints a fresh opaque execution id per call
and is the single authority every execution-side surface resolves through:
prepared/started/updated/ended events, the scoped tool's `execute` parameter,
owner/permission/worktree/call-context maps (registered and cleared in
`finally`), `afterToolCall`, accepted-message translation, TaskWait receipt
registration, nested `Task` parentage, persisted rows (`id === toolCallId` is
the execution id), `throughRowId` boundaries, and delivery receipts.

- **Lifetime.** The provider-to-execution binding stays active until the
  run's next assistant turn begins, not until `tool_end`: pi emits every
  `tool_execution_end` of a parallel batch before pushing the result
  messages, and a TaskWait accepts its receipt after the end frame. The
  execution-to-provider reverse lookup is retained for the run's whole life.
  A streamed call keeps one execution id per content-block position even if
  the provider backfills or corrects the raw id mid-stream. Calls that never
  reach `execute` (validation/blocked/unknown tool) still mint at their
  start frame, so their rows and accepted messages stay consistent.
- **Provider fidelity.** Live pi messages, arguments, signatures, and tool
  results are never mutated. The raw id leaves the run only as the trusted
  top-level `providerToolCallId` on the internal `tool_end` event and on the
  persisted delegate tool row (including nested `Task` snapshot rows, which
  the delegation-message snapshots must preserve across rewrites). It is
  never placed inside `details` or a result body and never decoded —
  composite ids are carried whole.
- **Rebuild boundary.** Provider history reconstruction (`carryToolCall`,
  `toolResultFromUi`, shared by delegate replay and session-transcript
  restore) reads the provider id only through `providerToolCallIdForRow`:
  the row must be a subagent row, bound to itself (`id === toolCallId`),
  with a non-empty trusted top-level `providerToolCallId`. Root rows,
  misbound rows, and same-named metadata forged inside tool `details` are
  ignored and rebuild with their own execution id. `throughRowId` always
  stays the execution id. The same
  presentation applies inside the rebuilt result: a host `review.messageId`
  echoing the row's execution id is presented under the provider id, so no
  execution-side identity crosses the rebuild boundary; all other result
  fields replay verbatim.
- **Limits.** Two calls sharing one raw id inside a single turn remain
  unsupported (the provider protocol's own limit; no FIFO disambiguation is
  faked). The registry's reverse map grows with the number of calls in a
  run and is discarded with the run. Persisted rows carry no provider
  signatures, so a restored conversation may lose signature-carrying
  provider blocks that a live continuation would have kept; stuffing
  signatures into `details` is explicitly not done. Rows persisted before
  this rule have no `providerToolCallId` and rebuild exactly as before —
  no legacy-data migration.

### 5f.6 Cold-start projection and lazy hydration (ADR session-storage-delegated-histories)

Delegated history is stored in its owner session (04-data-storage §2.1):
one stable owner session id and, per chain, one stable root delegation id
across the root launch and every resume. It is not an independent session,
and an independent user continuation of a settled leaf continues that same
chain — it never mints a new root and never wakes ancestors (above).

Cold start asks for exactly one host read: `session.get { id,
runtimeProjection: true }`, with no scope, window, or content limit
(06-host-rpc-protocol). The answer keeps today's shape, physical order,
counts, and validated compaction chain; parent and child non-tool rows are
full, structural child tool rows (`Task`/`TaskWait`/delegation-start,
referenced-parent, duplicated-call) are full, read-tool children
(`Read`/`Glob`/`Grep`/`BrowserPreview`) keep `toolArgs` plus
`readResultLineCount` on their `childPayloadSummary` marker, and remaining
child tool rows are marked shells — never omitted, so indices and pairing
are unchanged. The runtime never persists a shelled row, and no other
`session.get` call site sends the flag; an older host answers the legacy
full read.

The independent delegation-run path is opt-in on the same single cold-boot
read: `delegationRuns: true` is honoured only alongside an eligible
`runtimeProjection: true` (the sidecar cold boot above) or an eligible
`projectChildFacts: true` (a bounded latest main display read;
`delegationRunsForRead`). A bare or non-literal `delegationRuns`, and any
scoped, windowed, ordered, or content-limited shape, drops the flag. When
honoured the host answers from the independent path and echoes
`SessionDetail.delegationRuns: true` — the literal only; absent, `false`,
or any other value means the legacy answer above, shells included. An
older host that predates the flag ignores it and answers legacy. The echo
counts only when the caller opted in: an unsolicited or malformed echo on
a read that never asked for the independent path is legacy, so an older
`runtimeProjection` consumer can never mistake it for a seed whose
omitted rows must be fetched on resume. Display is unchanged: the
bounded latest main read still carries the existing `ChildRunFacts`
shape per retained `Task` row, with no new display shape.

Under the independent path the boot seed keeps main rows, structural
`Task`/`TaskWait` rows including nested ones, and the recovery-critical
final assistant row per `Task` call — the rows delegation recovery reads
as report evidence — and may omit every other child row entirely: no
shells are left behind, so shell detection alone cannot prove the seed
complete. Every chain rebuilt from such a seed is therefore marked
pending-hydration at boot (`historyFromIndependentDelegationRuns`).
Resuming a pending chain always lazy-fetches its authoritative scoped
chain first — even when the projected run holds zero child rows, and
even after live appends have landed on top of the seed — and membership
clears only after a validated fetch merges shell-free; a failed or
partial fetch keeps the chain pending, refuses that resume, and retries
on the next one. Live rows are never overwritten by the merge and never
leak into the parent context, canonical surfaces, or compaction.

The echo alone is not a complete independent answer. On the independent
runtime response the host also sends `delegationRunHistory`: one entry
per independently shortened call (`DelegationRunHistorySummary`:
`callId`, the DISTINCT direct-child count replay would serve,
`readFiles`, `readLineCount`, and `lastRowAt` in epoch ms) — eligible
only for fully attributable calls. The runtime seeds each chain's read
statistics and recovery timestamps from these summaries exactly as the
legacy shell seed did, across every call of a multi-call chain and
before any fetch. An opted-in echo whose summaries are absent or
malformed (`delegationRunHistoryForDetail`) refuses the independent
bootstrap outright — the caller never accepts a partial independent
seed; no summary is ever required of a legacy or older-host answer.
Pending clears only when the validated fetch meets each shortened
call's floor: at least the expected distinct child ids attributed to
that call, with every boot-retained row id still so attributed, and
every fetched row for the call carrying the chain's recorded agent
identity. A count-matching answer attributed to the wrong agent or
call is refused before merging and never relabelled; the resume
retries on the next attempt. Later valid rows beyond the floor are
permitted, a genuine zero-record call passes with none, and mixed
legacy calls carry no floor and are not double-counted. Fetched rows
merge verbatim at their own call's anchor. An empty summary set
while omissions are claimed, or a summary naming an unknown call,
refuses the independent bootstrap; a compaction record accounts for
summary calls whose rows compaction has already retired.

Bodies the compact seed lacks are hydrated lazily, only when a consumer
needs them: `Task(resume)` seeding (the primary path, including
user-continue resume), a `ReadParentConversation` that must serve a shelled
parent row, and delegation recovery when its report evidence is shelled
(normally the kept final-assistant/`Task`/`TaskWait` rows suffice). The
fetch is the existing unbounded `historyScope: { kind: "delegation", id }`
read — whole connected chain in physical order with `historyContext` and
`historyRuns`, resolved from any delegation or Task call id in the chain.
Fetched rows replace seeded rows by id in place, live rows stay after the
seed, and attachment hydration runs as for cold rows. A fetch failure,
`session: null`, or scope-echo mismatch is a hard error for that resume —
never a degraded or empty seed, and never a silent empty history on cold
start. No chain is prefetched.

## 6. Providers & models

> Full policy: `11-provider-model-system.md`, `12-provider-config-schema.md`, `13-model-catalog-and-selection.md`.

Coverage strategy:

1. **Native providers** exposed by pi-ai (OpenAI, Anthropic, Google, and others available at pin version)
2. **OpenAI-compatible** first-class path for gateways and long-tail vendors
3. **Custom providers** with protocol profiles
4. **Refreshable model catalog** + **free-form model IDs** (no closed allowlist)

MVP UI always includes at least:
- OpenAI
- Anthropic
- Google Gemini
- OpenAI-Compatible (generic)
- Custom provider entry

Runtime responsibilities:
- resolve `(providerId, modelId)`
- resolve and serialize the complete Pi catalog record, or label an absent ID
  with the unknown generic fallback
- resolve model reasoning capability and effective thinking level from the
  Pi catalog record
- fetch secrets via host (never cache raw secrets in logs)
- translate vendor failures into provider AppError codes
- stream tokens/events to orchestrator
- support abort/cancel mid-stream

Local models are supported through OpenAI-compatible endpoints (Ollama, LM Studio, vLLM, etc.).

### 6.1 Plugin-owned Composer transforms

Composer text transforms are contributed by explicitly installed plugins
through the permission-gated `composer.transform` capability. The host sends
the selected draft and optional model key to the plugin, without transcript
history or attachment data. A plugin may use the generic `agent.complete`
capability to request a one-shot completion; that path creates a separate
completion context and does not instantiate a session agent, expose tools, or
persist a turn. API keys and vendor refresh credentials remain in Electron
main. OpenCode Go one-shots reuse the conversation id as `x-opencode-session`
when a session is present; otherwise the runtime synthesizes a per-call id.

### 6.2 OpenCode session routing headers

Chat, subagent, context-compaction summary, plugin-owned prompt-enhancement,
and other plugin one-shot completions whose provider is `apiStyle: opencode_go`, whose
`vendorKey` is `opencode` or `opencode-go`, whose pi-ai provider id is one of
those values, or whose base URL host is `opencode.ai` send:

- `x-opencode-session`: the durable conversation id, or a per-call UUID when
  the caller has no session
- `x-opencode-client: pi-desktop`
- `User-Agent: pi-desktop/<APP_VERSION>`

Caller-supplied headers override the client and User-Agent defaults. An empty
session header is restored from the conversation id so OpenCode Go cannot
return `MissingSessionID`. A provider-row `headers` map is applied after this
merge (headers plus a fetch wrapper) so custom values win over the OpenCode
default and over adapter last-writes. The Google adapters take the merged
`headers` without the wrapper, because they reject any other `fetch`
(issue #1072). Reserved keys cannot smash
`x-opencode-session`. This is an agent-runtime concern, matching the
official Pi coding-agent attribution layer; pi-ai's `sessionId` stream option
does not emit `x-opencode-session`.

The context-compaction summary is a provider request of the same kind, but the
harness assembles its own stream options and never passes the session's stream
function, so agent-runtime applies the header merge to the model collection it
hands to compaction. That request carries the session's conversation id rather
than the per-call id the harness would otherwise mint, so a summary reaches the
same gateway backend as the conversation it summarizes.

The same seam restores the conversation key itself. pi-agent-core asks for
`cacheRetention: "none"` on a summary, and the Responses-shaped adapters read
that as "no `prompt_cache_key`", so the summary alone drops the identity every
other turn sends; a gateway fronting a Codex backend rejects such a request with
400 `invalid_responses_request`. For `openai-responses` and
`openai-codex-responses` the summary payload therefore carries the session id as
`prompt_cache_key` (clamped to the adapter's 64-character limit) unless the
adapter or a caller already set one. Every other wire API keeps its payload
exactly as the adapter built it, apart from the unrecognized-endpoint key of
§6.3, and the key is added on a copy, so a caller's
payload hook keeps its own object and its return value still wins.

### 6.3 Session identity for endpoints the adapters leave anonymous (issue #1634)

pi-ai supplies a conversation id by itself only where a vendor published one:
the Responses adapters send `session_id` and `x-client-request-id` on each
request, and the Chat Completions and Anthropic Messages adapters send their
session headers only while `compat.sendSessionAffinityHeaders` is set, which
defaults to OpenRouter. The Chat Completions body key is narrower still,
gated on `api.openai.com`. A provider row the user pointed at their own gateway
or relay would therefore send every session of one credential with nothing
reliable to tell them apart: reverse proxies commonly discard `session_id`
because its name contains an underscore, while many gateways do not recognize
`x-client-request-id` as a stable session key.

Agent-runtime stamps that identity itself for a row whose base URL host is not
a published vendor host (`NAMED_ENDPOINT_PRESETS`), on the
`openai-completions`, `anthropic-messages`, and `openai-responses` wire APIs,
and not on the OpenCode path that already carries its own session header
(§6.2):

- For Completions and Anthropic, the built model's `compat` gains
  `sendSessionAffinityHeaders: true` with
  `sessionAffinityFormat: "openai"`, so the adapter writes `x-session-affinity`
  and `x-client-request-id` beside `session_id`. That default is spread under
  the row's own `compat`, so an explicit catalog entry still wins.
- A custom Responses endpoint keeps the adapter's existing `session_id`,
  `x-client-request-id`, and `prompt_cache_key`; agent-runtime adds the stable
  `x-session-affinity` alias through stream options so a reverse proxy can
  route the session after dropping underscore headers.
- A Chat Completions request body that carries no `prompt_cache_key` gains the
  session id as one, clamped to the adapter's 64-character limit. The key rides
  a copy of the payload and is appended after every other payload hook, so an
  extension that rewrites the payload cannot drop it.

The identity reaches session turns, subagent turns, context-compaction
summaries, and plugin one-shots that were handed a session id. A published
vendor host keeps its current request bytes, and a caller with no session id
gains no affinity header or body key.


## 7. System prompt composition

```text
[primary Agent persona: builtin product prompt, or the selected user definition]
+ [platform operational rules: collaboration, search, edit contract, shell, scratch, delegation]
+ [workspace info]
+ [tool instructions]
+ [APPEND_SYSTEM.md, when present — additive user layer]
+ [project instruction chain (AGENTS.md), when present — keeps the last word]
```

The persona slot is the only place a persona comes from. `SYSTEM.md` is not a
layer: it is retired, so no composition path reads it (§7.0.1).

### 7.0.0 Chronological system state (issue #1285)

The Pi agent loop owns `toolsAdded` / `toolsRemoved` declarations, including
same-name schema replacement. Desktop never moves an update ahead of the user
or ToolSearch result that preceded it. Instruction composition uses independent
`runtime`, `skills` (loading instructions), `skill:<exact-id>` (one catalog
entry each), and `context` sections. Refreshing an idle skill catalog appends only
changed entries, uses null to revoke removed entries, and updates the executable
catalog. Unchanged entries and loading instructions are not repeated. Restoring
an older aggregate `skills` section upgrades it once at the continuation
boundary; checkpoints retain the effective per-entry state. Bodies remain
on-demand and permission-checked. Different plugin tool schemas/permissions
invalidate idle reuse even when their names are unchanged.

The host-owned activation state for bundled skills is read when a session
catalog is built. A disabled built-in is omitted from the prompt and slash
catalog, and a stale direct load through `Skill` is refused. This switch governs
the skill document only; associated agent tools keep their independent
registration and activation behavior.

A repeated `Skill` load is answered from the context it already occupies. When an
identical complete skill document is currently visible as a successful `Skill`
result in that agent's own model context, the runtime returns a short reuse
notice naming the requested id instead of the body; otherwise the full document
loads. Availability is derived from that context, never from a loaded flag: a
For calls in one parallel assistant batch, an earlier successful same-message
load counts once its host read settles, in source call order. Host reads still
overlap; only duplicate-result selection waits, so one body is returned without
serializing unrelated tools.

body dropped by compaction, retained only in part, never delivered
successfully, or revised on disk loads in full, and the caller's id plus the
call/result protocol are unchanged. A delegated call is decided by the context
of the delegate that owns it, supplied to the tool scope for the duration of
that call only, so one child reuses its own earlier load while the session and
its sibling children each keep their independent answer. The recorded result
row carries what the model actually received, so an expanded row, a restored
session and a replayed checkpoint match the live context.

Before model dispatch, Desktop acknowledges new system records through Host's
existing transcript writer. Restart replays these provider-neutral records in
order. An old history without records receives the current declaration at its
continuation boundary; Desktop does not invent historical instructions. Explicit
compaction saves the effective system state once before summary and retained
tail; it does not replay old tool deltas or preserve removed tools.

Mid-conversation instructions, tool additions and full tool changes are separate
capabilities. Desktop accepts catalog opt-ins only for the same published model,
wire API and effective endpoint (including path and port). Unknown models,
changed bindings and unverified relays use Pi's conservative request projection.
Partial support keeps instruction updates but folds tools as required; removals
and redefinitions use the adapter's supported fallback. Model switching never
rewrites the canonical journal. Cache savings depend on the actual provider;
unsupported routes may still rebuild the request prefix.

Published model limits, prices and modalities remain owned by models.dev. Its
runtime projection separately carries Pi's exact published transcript capability
flags and original binding. An enriched metadata source does not grant native
support by itself, and account overrides never replace that original binding.

The pinned Pi patch declares mid-conversation system support for
`deepseek-flash` on its published `openai-completions` binding at
`https://api.deepseek.com`. Skill changes on this binding append system updates
without rewriting the previous request prefix. This does not enable native tool
additions or changes, and does not apply to unverified gateways, aliases or APIs.
The declaration comes from the patched Pi catalog, not provider settings or a
second Desktop model catalog.

When restoring assistant history, map the current local account ID to the Pi
model's provider identity and retain recorded model IDs. A different recorded
account or model remains distinct. Legacy rows without identity retain the
current-model fallback. Same-model Completions reasoning stays in its native
reasoning field, never appended to visible answer text because of an account
UUID/vendor-name mismatch. The same rule applies when `seedDelegateMessages`
rebuilds a Task(resume) history: tag restored assistants and synthetic
tool-call carriers with `model.provider` / `model.id`, not the account row id.

### 7.0.1 Additive user instruction file (issue #542)

The `[APPEND_SYSTEM.md, when present]` layer is the only user-owned context
file: `APPEND_SYSTEM.md`, discovered per session launch from
`<workspace>/.pi/` (project, wins) and `~/.pi/agent/` (global), one file per
launch. A change to the resolved content retires the runtime through the reuse
match, so the next prompt recomposes; the file is not re-read per tool call
like the project instruction chain.

`SYSTEM.md` is retired across ADE. Desktop session launches, headless launches,
and native imported pi sessions no longer discover, read, replace, or fall
back to it, and there is no compatibility switch that restores it. The persona
comes from the primary Agent catalog only (ADR 0343): the selected definition's
prompt, or the explicit original builtin product prompt when the catalog is
missing, unreadable, or has no row for the requested id. A `SYSTEM.md` file left
on disk by an earlier build therefore has no effect. A user who configured
behavior that way copies or imports the text into a named primary Agent
definition; the app deletes or rewrites no user file.

Two deliberate properties of this layering:

- The persona slot owns the voice only. The operational rules below
  (collaboration, search, edit contract, shell, scratch, delegation, skills)
  are desktop mechanics no definition or context file removes.
- `APPEND_SYSTEM.md` is appended after the composed base prompt and before the
  project instruction chain, matching pi's ordering, so the user's own
  `AGENTS.md` keeps the last word.

The file is capped at 64 KiB, and a whitespace-only file counts as absent.
A native-pi session resolves its persona and additive text on the Desktop side
and hands both to the upstream loader explicitly, which is why no native
exemption remains: the loader performs no `SYSTEM.md` discovery of its own.

The base prompt states collaboration rules explicitly, because omitting them
is what produced silent sessions: "prefer concise, actionable answers" was the
only relevant line, and a reasoning model executed it as saying nothing at all.
Required behaviours, each one an observed failure inverted:

- answer in the language the user writes in
- one sentence before each tool batch in the same assistant message as the
  tool calls, and no silence longer than one tool batch or 60 seconds of work
- anything the user asked is answered in visible text; reasoning is not shown
  to them and does not count as an answer
- the final message is self-contained
- work is carried through end to end rather than stopping at analysis
- tool calls go through the native tool-call interface; a call written as prose
  (notably an OpenAI-style `multi_tool_use.parallel` wrapper) does not run, and
  the runtime logs it when a model emits one

It also states a search preference that matches the host-side budgets in
[16-tool-result-limits](16-tool-result-limits.md): scope `Read`, `Grep`, and
`Glob` with their own parameters instead of hand-rolling `cat`/`sed`/`grep`/
`find`. `Read` accepts only an existing regular text file. When a file name is
uncertain or a directory must be listed, an Agent activates `Glob` for the
current prompt through `ToolSearch` instead of guessing a name or reading the
directory. `Glob.path` is a directory, while `Grep.path` may be one file or a
directory tree. Calls use `Read.offset/limit`, `Glob.path/limit`, and
`Grep.path/include/outputMode/headLimit`; `filesWithMatches` or `count` avoids
unneeded content. Workspace-relative paths remain the portable default, with a
bounded command in the active shell only when native tools are insufficient.
Grep uses a system `rg` when one is installed and an in-process searcher
otherwise; the agent calls Grep rather than shelling out to `rg`. Bash must
still not assume `rg` is present. The agent must not repeat a search whose
answer is already in context.

The edit-discipline block carries the line-anchored `Edit` contract of
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md): the op
table, the `+`-only body rule, "ranges name changed lines only", "re-ground on
the tag returned by every successful write", and the worked anti-patterns. The
sidecar's `Edit` schema is `{ path, tag, ops }`; `old_string` and `new_string` no
longer exist, and the sidecar's tool description must stay byte-identical in
substance to host-core's `builtin_tool_defs()` entry, because a model taught one
grammar and validated against another fails every call.

### 7.1 Active tool context and on-demand loading (D185, ADR 0048)

The sidecar builds one complete tool registry. By default, each provider request
declares the mode's core set plus activated deferred tools. The verified Flash
binding uses the fixed-declaration policy below, while preserving the same
execution activation rules:

- Agent: `Read`, `Bash`, `Edit`, and `Write` (matching pi's coding-agent core)
- Agent: `TodoWrite`, because the agent prompt mandates the session checklist for
  multi-step work, and a capability the model has to go looking for is one
  it will not use
- Agent: `Skill` whenever the skill catalog is non-empty (D404, ADR 0230) — the
  `# Skills` section and a user-typed `/skill:<skill-id>` both ask the model to call
  it, and a tool that is missing from the schema cannot be called at all
- Agent: `Task`, `TaskWait`, `TaskList`, and `TaskStop` as well, whenever the
  subagent catalog is non-empty (§5f) — a capability the model has to go
  looking for is one it will not use, and the delegation lifecycle is worth
  the extra schemas per request
- Plan: `Read`, `Glob`, `Grep`, `BrowserPreview`, and `Bash`
- both modes: `ToolSearch` when at least one deferred capability exists

In Agent mode, `Glob` and `Grep` join `BrowserPreview`, plugin tools,
and plugin-development helpers in the deferred set. Both contract modes keep
their read/inspection core available, while the kind's submit tool
(`SubmitPlan` or `SubmitGoal`) is exposed only during the planning state, and
only for the active kind. Deferred tools are registered but their names and
compact
one-line descriptions appear in an `# On-demand tools` catalog; parameter
schemas do not. The catalog is bounded so a plugin with many tools cannot
recreate the original prompt bloat.
The model calls `ToolSearch` with an exact name or a short capability query.
The sidecar activates up to four matches, records their names in the canonical
`details.addedToolNames` field, and rebuilds the next-turn context with those
schemas. Providers with native deferred-tool search receive the definitions at
that load point; other providers receive the active definitions normally.

Deferred activation is sticky for the live runtime. At restoration, recorded
system messages (including a compaction checkpoint) define the active baseline
for ordinary on-demand histories. Only successful results after the latest
system record can add activation; older results must not resurrect removed
tools. Legacy histories without system records use successful results throughout
their effective context. ToolSearch accepts canonical `details.addedToolNames`
and historical `details.activated` / top-level `addedToolNames`; successful
results from deferred tools also restore their names. Failed results,
missing-result placeholders and assistant/user prose never activate tools.
Only names in the current mode's deferred catalog are eligible.

For the exact official `deepseek-flash` Chat Completions binding with verified
mid-conversation system support, the runtime instead declares the complete
catalog in deterministic name order on the first request. ToolSearch changes
activation without changing the declared schemas. A visible schema does not
permit execution: inactive deferred calls are rejected before extension hooks
and the Host; activated calls still require the existing mode and Host checks.
ToolSearch remains local and never grants approval or bypasses permissions.

Fixed declarations persist separately from activation. A version-1
`tool_activation` section records active names and a fingerprint of the account,
model, API, endpoint, schema catalog and deferred set. Activation changes append
at the continuation boundary, and the existing system journal/checkpoint saves
both declarations and activation. Restore only validated activation for a
matching fingerprint, plus successful ToolSearch results newer than that state;
never activate tools merely because the full snapshot declared them. Malformed,
unknown-version and mismatched activation state fail closed. A catalog/schema,
mode, account, model or route change creates a new epoch and requires new
activation. Removal immediately removes the tool from executable registration.

If the full catalog exceeds 128 functions or its prompt/schema estimate cannot
leave the normal retained-tail budget below the compaction threshold, retain
on-demand declarations and emit a diagnostic explaining that ToolSearch cache
stability is not guaranteed. Do not truncate tools. Other models and unverified
routes retain the existing Pi projection. First-request schema overhead increases;
cache stability does not imply that short conversations become cheaper.

For user-visible HTML deliverables, the default system prompt asks the agent to
activate `BrowserPreview` once after creating the page or making its first
meaningful visual edit, using a workspace-relative path. The agent reuses the
live-reloading preview while iterating instead of issuing repeated preview
calls. Generated, test-only, and non-visual HTML files are excluded. When the
tool is deferred, `ToolSearch` must activate it before the preview call.
### 7.2 Primary Agent persona prompt (supersedes Plan/Goal prompt requirements)

*(D670 / ADR 0343: the former Plan (§7.2) and Goal (§7.2a) prompt requirements
are removed. The history — one-submit rule, host-written immutable artifacts,
no-chat-confirmation — is retained in git, not rewritten.)*

The session system prompt is composed of the builtin or selected user-owned
primary Agent persona (the resolved Markdown body verbatim) ahead of the tool
guidance, workspace guidance, and project instruction chain (§7.3). A
user-authored persona steers behavior only: it cannot grant tools, models,
permissions, or thinking configuration beyond what the session and the open
harness already allow. When the selected `agent_id` is unknown or its file is
unusable, the host uses the builtin `default` prompt and records a diagnostic;
session launch never fails for a catalog problem.

### 7.2b Subagent prompt composition (D201, ADR 0062)

A delegate's system prompt is composed in the sidecar from three parts, in this
order: the delegation framing, the definition's Markdown body, and the tool
guidance its resolved tools earn. The body sits ahead of the workspace guidance
so a project's own instructions still have the last word.

The framing states execution facts that are not inferable from the body:
the current agent, its direct owner (or that the user started it), the
delegates it may currently reach, and its effective tools. It must not
prescribe the user's way of working, assert a leaf-only position, or grant
tools, models, or permissions beyond what the session and the resolved
definition already allow. Listed names are the spawn-time resolved set
(`"*"` expanded against the environment, or the definition's explicit
ordinary-tool list). A read-only
definition is additionally told never to report an edit it could not have made;
a write-capable one is told to touch only the files the task is about.
Mutation framing uses the resolved set, not the raw frontmatter extras.

Guidance blocks are the same text the session prompt uses, included only when
the resolved tools include the matching name: search/read scoping for
Read/Grep/Glob, edit discipline for Edit/Write, the command shell contract for
Bash, the `# Skills` catalog when `Skill` is present, and the scratch-directory
rule when the session has a scratch directory and the delegate can write. The
project instruction chain (§7.3) is appended last, so a delegate follows the
same project rules as its session.

### 7.3 Project instruction chain

The Electron main process first resolves the global
`~/.pi/agent/AGENTS.md`, then project instruction files inside the
session-bound project root when a runtime starts. For each project directory it
uses at most one non-empty file in this order: `AGENTS.override.md`, `AGENTS.md`,
`CLAUDE.md`, then `.claude/CLAUDE.md`. Entries are concatenated from project
root to the target directory, so the closest file appears last and takes
precedence. The initial chain targets the project root. Before a `Read`,
`Write`, `Edit`, or `BrowserPreview` call, the sidecar asks Electron main to
resolve the target path and replaces the active instruction section with that
path's complete chain before the tool executes. This keeps rules lazy and
prevents sibling-directory rules from persisting after the agent moves to a
different file tree.

The session-bound project root is passed with the runtime launch metadata and
registered by Electron main before each prompt or compaction request. The
sidecar cannot select a different root. During one prompt, path-resolution
claims are cached by project root and target directory, so repeated file tools
in the same directory do not perform another IPC request. Claims are discarded
at the next prompt, allowing edits and newly created instruction files to take
effect without a stale cross-message cache.

Path-specific resolution is best-effort and has a 2-second deadline. If the
resolver or its host RPC is unavailable or exceeds that deadline, the file
tool continues with the runtime's base/root chain rather than waiting for the
general host RPC timeout. A failed resolution never leaves a previously
resolved sibling-directory chain active.

**Delegate path-rule ownership.** The root agent keeps the behavior above
unchanged: its initial prompt targets the project root, and its own path
resolution replaces its active instruction section as before. Every delegate,
by contrast, is owned by a single per-child instruction owner
(`DelegateInstructionOwner`, keyed by delegation): a child always starts from
the project BASE chain — the root-targeted initial chain — never from its
parent's or the root's current nested chain, so a nested grandchild starts
from BASE exactly as a first-level child does. Only that child's own
successful path resolution replaces its own current chain, and the replacement
is visible on its next request; a failed resolution leaves its own prompt on
the BASE chain. Ownership is isolated in both directions: one child's resolved
rules never reach a sibling, its parent, the root, or a child it spawns, and
no child's apply ever rewrites another agent's prompt. Generations make stale
results inert: each claim takes the owner's next generation, and a resolution
that lands after a newer claim, after settlement, or after cancellation is
discarded and must not overwrite the child's current chain (the tool call
itself still proceeds with the prompt the child already had). The resolution
*promise* may be shared read-only — the per-directory claim cache keyed by
project root and target directory means concurrent readers of the same
directory observe one resolution — but each agent applies it only to its own
prompt under its own generation guard; caching the promise never shares the
applied chain. Resolved instructions live in the system prompt only: they are
never written into a tool result, so file contents and tool output carry no
instruction text. Existing permission and cancellation semantics are
unchanged, and no persistence format changes: the owner is in-memory runtime
state that dies with the delegation, and the BASE chain is recomputed from
the session's project instructions, not stored per child.

All discovery stays within the session project root. A target path outside the
project root, or the root path itself, resolves to the root's own chain instead
of an empty result. File tools on attachments or other locations therefore
keep the root chain (which may itself be empty). Empty, unreadable, and
out-of-root files are skipped. The global file and the combined project
entries have independent 32 KiB UTF-8 budgets, so an oversized global file
never removes project instructions. A file that exceeds its remaining budget is
cut on a UTF-8 character boundary and followed by a
`[PI-Desktop truncated <source>: loaded the first <n> of <total> bytes; ...]`
notice; project files after a truncated one are not loaded. Source paths are
labelled under `# Project instructions`.
The sidecar never reads workspace instructions directly. A changed root chain
recreates an idle runtime on its next prompt; nested instructions are resolved
again when a relevant file tool runs. The resolver's timeout and fallback
are operational safeguards; they do not emit a separate timing log record.

Settings provides dedicated management for the fixed global path. The Projects
view project-list menu provides an `AGENTS.md` editor for its corresponding
registered project root. Its IPC does not accept arbitrary renderer file paths.
Saves affect the next prompt without restarting the application.

For an isolated session (ADR 0329) the launch metadata carries a separate
`workspaceRoot`, its git worktree: the instruction chain and its path
resolution are rooted there, so the agent follows the worktree's own
`AGENTS.md` files. `projectPath` stays the project identity for memory,
skills, plugins, MCP servers, subagent definitions, the additive
`APPEND_SYSTEM.md` layer, and group context. The system prompt adds a short
isolated-workspace note (work only in the worktree, use the `PI_PORT` block,
leave branch changes and
merging to the user, and how to resolve a merge conflict).

## 8. Concurrency

| Scope | MVP policy |
|---|---|
| same session | single turn serial |
| different sessions | limited parallel |
| tools in one assistant message | parallel by default (ADR 0340) |
| `Task` calls in one assistant message | share the same parallel policy; 10 running delegates per session (ADR 0089) |

Independent calls in one assistant message start together in both the parent
session and a delegated `SubagentRun`. pi-agent-core's pinned parallel default
owns this policy; the runtime does not force unrelated tools to be sequential.
A dependency is expressed in a later model turn, after the earlier results
return. Calls may complete in a different order, but the next model request
receives their `toolResult` envelopes in source call order with the original
tool-call identities and content.

Delegates issue host calls independently, and their existing concurrency cap
still applies. Host-core's one-mutation-per-session admission keeps actual
mutations from tearing but leaves two same-path calls unordered, so the
sidecar's shared `PathMutex` serializes `Write`/`Edit` calls on the same
normalized path before they reach the host; calls on different paths do not
wait on that mutex. Permission/mode admission, deferred activation,
cancellation, and delegate tool scope remain per call and unchanged. This is
what keeps the per-path edit-recovery rules of
`03-tools-and-permissions.md` §4d meaningful under fan-out.


Selecting another project tab affects only the visible shell workspace. It
does not dispose, abort, or re-root a runtime belonging to another session.

## 9. Abort semantics

- stop model stream
- attempt cancel interruptible tools: every host-bound `tools.execute` of a
  running turn is cancellable on its own `(sessionId, toolCallId)` identity —
  not only Bash or image generation, and with no tool-name or turn prerequisite.
  An abort signal that fired before the call was dispatched is not swallowed:
  the call is refused there instead of started later in the turn's wake.
- do not auto-rollback completed writes
- mark turn aborted in UI/storage
- preserve elapsed response duration; when provider final usage is unavailable,
  estimate visible thinking plus answer output at four Unicode code points per
  token and persist it as `responseOutputTokens` display metadata only.
  Aborted, failed, and in-flight turns never contribute generation-throughput
  samples: the displayed speed folds only settled complete responses, so a
  stopped turn shows `—`, never an estimate. One sample is one settled
  complete provider request. Its numerator is the provider's full reported
  output count for that same request (`usage.output`, which already includes
  reasoning tokens as reported, so reasoning is never added a second time),
  and its duration is that request's complete monotonic span from model
  invocation (dispatch) to response completion, including the wait for the
  first content. Stream chunks are never observed: a buffered response, many
  deltas, and one delta with the same output count and request duration
  report the same rate. Tool execution and user wait between requests belong
  to no request span and are excluded, as are failed and aborted attempts and
  provider retries that a successful attempt replaces. A request with a
  missing or invalid output count or a missing or non-positive duration
  commits no sample — no local estimate is ever substituted for a missing
  provider count or span, and first-content timing is never used. Parent
  turns and subagents use the same provider count and request span, and an
  aggregate is `sum(tokens) / sum(durationMs)` over the valid successful
  requests, never an average of per-response rates
- generation-throughput spans are real monotonic milliseconds, so they are
  fractional. The exact figure crosses the runtime → Host boundary unchanged:
  `meta.throughput` stores `tokens`, fractional `durationMs`, `samples`, and
  `basis: "request"` (unversioned: no measurement revision is carried),
  legacy integer payloads still load, and the consumer derives TPS from the
  same fraction. A payload that cannot index a rate (negative, non-finite, or
  fractional counts) is rejected at that boundary, never normalized into
  empty stats; the value lives in the existing message metadata, so no schema
  migration is involved
- only a valid stored `request` total joins the fold: unversioned (no
  `version`), with finite non-negative integer `tokens` and `samples` counts
  and a finite positive `durationMs` — including historical persisted rows
  recorded on that basis. A versioned, malformed, or fractional-count total
  and totals on the retired `client-estimate` bases (every revision), the
  `stream` basis, or without a `basis` are kept in place for backward
  compatibility and still deserialize, but every aggregator and renderer
  treats them as absent and rejects the figure whole, never normalized: they
  are never mixed with request-basis samples and never recalculated, because
  their tokens and span cannot be reconstructed from the stored fields. A
  request with a missing or invalid output count or a missing or
  non-positive duration commits no sample
- preserve request-to-first-response wait and streamed thinking/answer duration
  on assistant messages when available; stopped streams retain the elapsed
  streamed duration captured before cancellation
- renderer smart-stop transcript undo and structured Composer restoration are
  reconciliation after abort; they do not change runtime cancellation or roll
  back completed tool effects

## 10. Explicit non-goals

- no DOM knowledge
- no direct FS access bypassing Rust host
- no secret leakage into events/logs

## 11. Implementation status (M5)

Implemented: streaming turns over the OpenAI-compatible protocol path
(universal escape hatch, D024); one active turn per session enforced with
`AGENT_BUSY`; real `turnId` returned per accepted prompt; provider failures
mapped to `PROVIDER_UNAUTHORIZED` / `PROVIDER_RATE_LIMITED` /
`MODEL_NOT_CONFIGURED` / `STREAM_FAILED` / `TURN_ABORTED` where detectable.
The desktop development lifecycle rebuilds `packages/agent-runtime/dist`
before Electron starts so the spawned sidecar always executes the current
normalization and error-mapping source.

Tracked gaps (post-MVP backlog): richer system prompt composition (§7) and
provider/model catalog discovery beyond the currently wired paths.

## 12. Native Pi continuation runtime (ADR 0254)

The sidecar selects runtime by session source. Desktop-owned ids continue to use
`DesktopAgentRuntime`, host turn rows, and the host persistence outbox unchanged.
Opaque `native-pi:` ids use a dedicated coding-agent `AgentSession` constructed
with the original v3 `SessionManager`, Pi `ModelRuntime`, `SettingsManager`, and
`DefaultResourceLoader`. Native context is built by the SDK from the active tree
leaf, compaction, model/thinking changes, and context-bearing custom messages;
it is never reconstructed from renderer `UiMessage` rows.

The Pi 1.1.0 SDK also applies append-only `context_edit` entries to this model
projection. An edit can omit or replace an earlier message for later provider
requests without rewriting its raw JSONL entry or the visible native history.
Native Pi extensions use the SDK's boundary hooks; all entries they append,
including context edits, pass through the sidecar's lease and parent-chain
guard. This native extension lifecycle is separate from the Desktop Agent
extension adapter described in [trusted extensions](../07-plugins/16-trusted-extensions.md).

The first native slice supports text prompt **without model tools**, stop/abort,
and explicit refresh. `createAgentSession` receives `noTools: "all"`; neither
built-in nor extension tools may bypass Desktop permissions. Tool parity awaits
an explicit permission bridge. Native extension startup/resource discovery binds
with the SDK headless UI and unsupported session-control actions; guards and
listeners are installed before startup appends. Binding failure disposes the
session and releases ownership. Pi extensions remain trusted local code, not
Desktop plugins.

A native fork (`native.session.fork`) branches the parent snapshot in memory:
the SDK extracts the anchored branch using its native label/compaction
re-chaining rules, drops later and sibling entries, and never touches the parent
file or its manager. When the anchored branch recorded no model, the child
records the parent session's saved provider/model; when it recorded no
thinking-level change, it records the parent's saved level, while an explicit
branch value (including off) wins. The child is published as a complete new
file whose staged and published bytes must still match the captured
device/inode/size/hash before it is projected or registered; an altered file
fails closed without returning a child. A fork is a data-only copy: it executes
no model and loads no project resources, so it stays available while the parent
is provider-unavailable or project-untrusted, without granting prompt

ModelRuntime performs its public offline initialization to restore the local
catalog and auth snapshot. Native Composer readiness uses native `canPrompt`,
not Desktop provider or secret availability. Owned idle leases remain usable;
active turns stay stoppable through retries/compaction, reject overlap without
disposal, and publish exactly one terminal event after SDK prompt settlement
and final persistence (including `agent_settled` hooks). An error rejection
uses the error terminal path instead.

The native dispatcher carries the optimistic `userMessageId`; a
`user_message_persisted` event acknowledges the SDK-assigned durable entry ID
after the guarded append. No caller ID is written into native JSONL. The
renderer reconciles active, retained, and cached rows by identity, never text.
Native abort refreshes the original transcript instead of smart-stop rewrite.

The saved provider/model and configured Pi auth must resolve exactly; there is
no Desktop provider fallback. Missing cwd, required project trust, unsupported
format, repair-needing newline, unavailable provider/auth, active lease, or
external byte change makes continuation fail closed while detail remains
browseable.

### Provider certificate trust (issue #714)

The desktop sidecar's effective trust set is the union of Node's bundled
roots, the inherited `NODE_EXTRA_CA_CERTS` set, and the OS trust store, with
chain and hostname validation on. On Windows and Linux the launcher passes
Node's `--use-system-ca` to obtain the system roots. On macOS the Electron
build applies that flag by replacing the bundled roots instead of adding them
and its system enumeration misses public anchors (issue #1187), so the
launcher omits the flag and the sidecar merges the three sets into the default
CA set itself at startup (`agent-runtime system-ca`). Restart after updating
local trust or the extra-CA startup environment. Headless pi-host launch
behavior and System/Direct/Custom proxy routing are unchanged.

Explicit certificate verification errors are terminal for both setup and
stream recovery in main sessions and built-in delegates. Their structured
cause survives adapter message flattening, remains on the final error row,
and never triggers a provider transport rebuild. Protocol errors such as
`EPROTO` keep their existing retry behavior. See
[certificate trust ADR](../../adr/provider-system-certificates.md).

## Pi 1.1.0 execution boundary

Published model metadata and account entitlement come from one account-scoped
Pi Models collection. Effective binding projection is shared by launch, delegates
and compaction. Dispatch thinking normalization uses the resolved physical Pi
model; native null/unsupported mappings remain unavailable without mutating
saved preferences. Agent bookkeeping and omitted request reasoning are distinct.

Every physical stream attempt has an operation identity before dispatch. Usage
survives stream/result projection and events through Host/remote/renderer paths;
retries and images retain physical account/model attribution. Nested immediate
parent and owning Task remain distinct. The migration does not add coding-agent
AgentSession, Codemode or virtual routing. See the coding-agent design review for
future adoption conditions.
