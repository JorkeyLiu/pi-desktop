# ADR 0357: Runtime-owned handoff — an isolated summary request replaces the model-called handoff tool

- Status: Accepted for implementation (implemented and finally validated
  in the `jorkey/refactor/runtime-owned-handoff` worktree — see
  Evidence; landing decision pending, not approved by this record)
- Date: 2026-12-24
- Deciders: PI-Desktop core
- Supersedes: ADR 0356 (the model-called main-session self-handoff protocol,
  in full)
- Amends: ADR 0355 (retire main-session summary compaction) — one narrow
  exception, stated below; everything else in ADR 0355 stands
- Related: ADR 0299 (delegate budget protection and independent delegate
  compaction), ADR 0282 (bounded summary-request retries), ADR 0333
  (durable installed delegate handoff checkpoint), ADR 0344 (deterministic
  context rebuild and undo), `03-runtime/02-agent-runtime.md`
  §5.1/§5.1c and the delegate self-handoff passage,
  `04-ux/06-settings-ia.md` (Agent settings)

## Context

ADR 0356 gave the main session an opt-in relief valve below the hard limit:
at a safe boundary the runtime parked a transient request message, the
model answered by calling a dedicated `MainHandoff({handoff})` tool, the
submission parked until the next safe boundary, and the install filed the
message-flow reprojection plus that authored text. The delegate side
already had the same shape (`SubagentHandoff`). Two costs came with the
shape. The model's ordinary request had to carry a position-granted tool
plus a request message and rely on the model choosing to call it — an ask
the model could ignore, answer late, or spend tool calls refusing — and
the install waited for a later boundary even though the text was already
complete. The main runtime also grew a premature-final-answer machine
(suppressed terminal boundaries, bounded continuations, settle-time prose
mirroring) whose only job was to shepherd that tool call into existence.

The replacement keeps the user's opt-in and the install shapes, and
removes the model from the triggering path entirely. When an enabled
main-session or delegate handoff crosses its threshold at a safe
boundary, the runtime itself makes one isolated, tool-free summary
request on the model the run is already bound to; the model only writes
the summary text. A validated summary installs through the same
checkpoint paths ADR 0356 and ADR 0333 already established. Nothing else
about thresholds, settings, or persisted formats changes.

## Decision

- **Runtime-owned trigger, isolated summary request.** While a run's
  handoff setting is enabled (main: `AppSettings.mainSelfHandoff`;
  delegate: `AppSettings.subagentSelfHandoff`) and its threshold is
  crossed at a safe boundary, the runtime makes a separate summary
  request instead of asking the task model to call a tool. The request is
  isolated from the task conversation: it runs outside the agent loop,
  declares no tools, sends no `tool_choice`, and never continues the
  conversation's server-side thread (`disableContinuation`). It uses the
  run's currently selected model — the main session's selected model, or
  the model the delegate run resolved (a `Task.model` override, a
  definition pin, or the inherited session model) — through the existing
  provider header boundary, so the session's auth, provider headers,
  session-affinity/prompt-cache routing, and endpoint selection ride along
  exactly as the existing summary requests send them. The model's reply
  text is the handoff summary; no other output shape is accepted.
- **No ordinary-request exposure.** Ordinary task requests never carry a
  handoff tool declaration (`MainHandoff` / `SubagentHandoff` or any
  successor), a parked handoff request/reminder message, or a forced
  `tool_choice`. While the setting is `off` the behavior is exactly as
  before this feature — no summary request, no install. The ADR 0356
  premature-final-answer machinery (suppressed terminal boundaries,
  forced continuations, settle-time prose mirroring of the tool argument)
  leaves with the tool: there is no submission to shepherd, and the
  summary text never becomes an assistant transcript row.
- **Usage counted once, calibration untouched.** The summary request is
  billed and reported through the runtime's existing usage accounting
  exactly once. Its usage is never adopted as the calibration anchor for
  the ordinary context estimate: threshold and hard-limit decisions keep
  using the task request's own calibrated estimate (system prompt and
  tool schemas included), so a summary call can neither inflate nor
  shrink the measured occupancy of the conversation it summarizes.
- **One shared lifecycle, unchanged individual settings.**
  Main-session and delegate handoff share one boundary lifecycle: the
  same decision safeguards (a boundary's summary attempt may make up to
  3 raw provider retries and charges the failure streak **once** for
  that boundary — 3 consecutive failed boundaries gate re-asking — plus
  2 consecutive no-progress rollovers, the two-tool-call rearm, with a
  progressive rollover resetting the no-progress streak),
  the same safe-boundary evaluation points, the same manual-before-auto
  arbitration at a boundary, and the same single-flight rule — at most
  one summary request in flight per run; a second boundary reached while
  one is running reuses that attempt instead of starting another. The
  settings themselves stay individual and unchanged: main keeps
  `off` (default) / `context-tokens` / `context-percent` over the full
  model window (`ceil`, firing at `>=`, 128k fallback), captured at
  launch and compared by launch identity with no live setter; delegate
  keeps `off` (default) / `context-tokens` / `tool-calls` / `runtime`
  over the next-request occupancy, calls inside the current segment, and
  elapsed segment time. Counters and elapsed time reset only after a
  successful install, as before.
- **Validation, then bounded retries, then the original context.**
  Only a non-empty text reply validates; an empty, whitespace-only,
  thinking-only, or output-limited reply with no text counts as a failed
  attempt and installs nothing. Retries are gated by the failure kind
  under the existing classifications (the runtime `classifyAgentError`
  verdict the summary transport now carries, plus pi-ai's quota/billing
  pattern from ADR 0282): deterministic provider failures (auth,
  quota/billing, malformed request, model-not-configured) are never
  retried and fail on the first send; transient ones (5xx, 408, 429 rate
  limits, network/stream/timeout) retry behind a bounded, cancellable
  backoff (1s, 2s, capped at 8s) inside the one boundary loop — no pi-ai
  retry policy rides underneath it, so retries never stack; invalid
  output (empty/thinking-only/output-limited/oversized, carried as the
  transport's `invalid_output` failures) retries immediately under the
  same bounded raw-attempt budget with no provider backoff. Whatever the
  raw retry count,
  one boundary charges the shared failure streak **once**, so raw
  retries cannot burn the 3-failure gate inside a single boundary. No
  summary request is sent at or over the full measured-occupancy hard
  limit — for the main session, where the threshold itself is
  occupancy-based, and equally for delegate non-token triggers
  (`tool-calls` / `runtime`), whose trigger metric is not occupancy:
  the existing occupancy estimate is used guard-only for that check,
  and an unknown/unmeasurable estimate fails closed (no send). Sending
  into a context already at the hard limit could only overflow.
  Cancellation before the durable commit discards the attempt: abort or
  dispose stops the request where the provider allows it and makes its
  result unusable, and nothing installs. A stale result — the source
  context, run identity, or model binding changed after the request
  captured its input — is likewise rejected **before** commit. Once
  the checkpoint has committed, a late cancellation or staleness signal
  cannot un-file it: the outcome truthfully reports the checkpoint as
  installed/persisted rather than claiming a rollback that did not
  happen. Before commit, every failure (retries exhausted, cancelled,
  stale, invalid reply) leaves the run on the exact context it had: no
  checkpoint is filed, no user input is swallowed, and the boundary is
  charged once to the shared failure streak so it does not spin
  re-asking. This holds for the delegate too: its install is
  durable-first (next bullet), so a failed or refused durable write
  retains the original context exactly like a failed summary.
- **Main install: durable-first, through the existing checkpoint
  transaction.** A validated main summary installs exactly as ADR 0356
  installed a submission: system + the message-flow projection of the
  raw transcript after the latest real compaction + the boundary notice
  + exactly the latest injection (the summary text, user-role,
  transient; its only home is the retained tail), filed as the existing
  checkpoint family (`strategy: "task_flow"`,
  `rebuildMode: "message_flow"`, fixed message-flow summary marker) and
  recorded identity-only (`details.mainHandoff {version: 1,
  generation}` — never the body). The checkpoint is persisted before
  anything observable replaces the context, through the one shared
  checkpoint transaction manual rebuild and undo also commit through,
  durable-required against the capture; a failed write installs nothing
  and the run continues on its old context. Manual operations keep
  priority: a queued undo blocks advancing, a queued rebuild drains
  first, and pending steering defers the install until that input has
  landed. A manual queued operation that drains at the same boundary
  re-reads the context it installed before any summary request is
  captured, so the summary is always written against the post-drain
  context, never a pre-drain snapshot. The injected summary is not
  raw-transcript prose, so no later
  rebuild or projector treats it as an authored reply: a generic rebuild
  converges on the §5.1a baseline from the raw rows as it always has.
  A restart replays the latest checkpoint plus the raw tail after its
  boundary, and generation continues across restarts from the chain
  under the same safe-integer seeding rule as ADR 0356.
- **Delegate install: the existing shape, the existing record,
  durable-first.** A validated delegate summary installs exactly as an
  authored submission did: the immutable dispatch header, then every
  user direction the run was already given (provenance-replayed, in
  delivery order, images verbatim — never absorbed, never duplicated),
  then exactly one handoff message (the short framing line plus the
  summary text). The durable ADR 0333 record on the delegating `Task`
  row is unchanged in shape: monotonic in generation, carrying the
  installed summary verbatim, the boundary cursor, and the delivered
  directions, so resume seeding is unaffected. Ordering is now the
  user-approved durable-first contract (superseding ADR 0333 §6's
  replace-first order): the steering set and boundary cursor are
  captured from the context as it stands, the record is written, and
  only the resolved write — the commit point — is followed, with no
  intervening await or freshness gate, by the synchronous in-memory
  replacement. A pre-commit failure (cancel or stale identity before
  the write, a rejected append, or a writer-side boundary refusal such
  as an absorbed id naming no persisted child row) retains the exact
  original context, claims no generation, never reports an install,
  charges the boundary once, and reports `handoffCheckpointError`
  (`SUBAGENT_HANDOFF_CHECKPOINT_FAILED`); a later boundary may retry.
  A direction steered during the write stays in the loop's steer queue
  (it was never in the captured set), is delivered once after the
  install, and is captured by the next rollover — never absorbed twice
  or lost. Once the write has resolved, a late cancel/stale signal
  cannot un-file it: the replacement stands with its record,
  truthfully installed, never a fake rollback. A successful write
  clears any checkpoint error an earlier failed boundary left on the
  run (and the runtime record clears its own on its acknowledged
  write), so results never report a stale failure. A run constructed
  without a persistence callback refuses its install in the default
  durable mode (the production runtime always supplies the callback)
  instead of silently succeeding in memory; only an explicitly
  declared ephemeral (no-storage) run installs in memory only. New
  rollovers add no tool-call row to the delegate transcript: the
  summary request is not a task action and leaves no row of its own.
  Persisted historical `SubagentHandoff` calls keep decoding and
  rendering as before.
- **Delegate compaction stays independent — it is not a fallback.**
  ADR 0299's delegate compaction and degradation remain the delegate's
  own safety pass, decided on their own terms at the boundary exactly
  as before. A failed handoff summary does not invoke, widen, or
  relax that pass, and this decision adds no equivalent pass for the
  main session: main failure retains the original context below the
  hard limit, and at the hard limit the existing terminal
  `CONTEXT_TOO_LARGE` error stands.
- **The narrow exception to ADR 0355.** ADR 0355 retired every
  main-session summary path. This decision re-admits exactly one: the
  opt-in, threshold-triggered, isolated summary request above, used only
  to author the next context's handoff injection. It restores no generic
  compaction: no automatic threshold or next-turn compaction, no
  provider-overflow compressed retry, no `new_context` tool or budget
  reminders, no `/compact` builtin, no alternate strategy switch, and
  no new settings toggle beyond the existing handoff settings. The
  legacy compact surfaces keep rejecting with
  `CONTEXT_COMPACTION_RETIRED`, the hard limit remains the only guard
  below the opt-in threshold's reach, and stored checkpoints of every
  earlier family keep decoding and replaying unchanged.
- **No new surface.** No IPC, RPC, sidecar, settings-schema, storage
  schema, or persisted-format change is introduced. The immortal
  settings fields (`mainSelfHandoff`, `subagentSelfHandoff`) keep their
  shapes, defaults, and ranges; checkpoint `details` stay opaque on the
  host; legacy records — including a `mainHandoff` record still carrying
  a `text` body, and historical delegate handoff tool rows — are still
  accepted on read, with bodies never authoritative where ADR 0356 or
  ADR 0333 already said so. There is no legacy persistence path for the
  new protocol: a summary exists only as the installed injection (main)
  or the installed summary record (delegate). A later record,
  [ADR 0358](0358-retire-explicit-delegate-termination.md), separately
  retires the delegate explicit-termination setting and tool (including
  its remaining settings-schema, sidecar, and launch forwarding); that
  retirement is not part of this decision and does not change the
  durable-first install order decided here.

### Amendment: summary-request input (D684, 2026-12-24)

This amendment specifies what an isolated handoff summary request may carry
(main session and delegate alike, through the shared lifecycle above); it
changes no trigger, safeguard, install shape, or persisted format.

**Full tool text; two distinct over-budget gates.** The summary request
carries tool calls and results as their full recorded text (complete
serialization, no per-tool cap), not as shortened execution receipts, in
one prepared request frozen per boundary and reused for its estimate and
every retry/send. The hard-limit guard is judged on snapshot or measured
full occupancy — never on the summary estimate — and waits with no send
at or over the hard limit (unknown occupancy fails closed); separately,
an estimate over the summary-input limit fails the boundary
(`summary-input-too-large`) with no send, truncation, chunking, or
fallback, charging the failure streak once. The classic 2,000-char
tool-result default and ADR 0282's reduced/chunked sizing stay
traditional-compaction machinery and neither cap nor rescue this path.
Traditional compaction is otherwise untouched: the ADR 0299 delegate
protection pass and legacy summary records keep their existing sizing,
caps, and fallbacks. Full input text is not a lossless guarantee — the
summary remains model output and may still omit or merge material, and
no absolute lossless carry-over is promised anywhere in this record.

**Direct-task context, for the summarizing model only.** The summary request
may additionally name only the summarised run's current direct tasks that are
still active or eligible to be collected, each by agent, identity, and
status — and solely when the spawning `Task` recorded an actual short
`description` (trimmed, at most 200 chars), that description. The full brief
(`task`) and any report body never ride along, there is no objective
fallback, and a missing or oversized `description` omits the field. The
summarizing model decides how that context is woven into the natural
narrative summary. The runtime does not splice a task roster into the
installed recovery body — the main injection is exactly the summary text
and the delegate handoff message keeps its existing framing — exposure to
the summarizing model marks no task report consumed and adds no
model-consumption state, and it does not by itself trigger an immediate
further handoff. Collection, consumption, and re-arming keep their existing
paths and safeguards.

## Consequences

- An enabled run trades the model-called dance for one extra provider
  request at the boundary: the summary call's own tokens are billed once
  (above), it adds latency at that boundary, and its reply can fail where
  a determined model-authored tool call might eventually have succeeded.
  The shared failure streak bounds that cost (charged once per failed
  boundary, however many raw retries it made), transient retries wait
  on the bounded cancellable backoff, and pre-commit failure is safe
  for both owners: the run continues on the context it already had,
  including on a failed or refused delegate durable write (see the
  delegate bullet).
- The model's ordinary requests get simpler: no handoff tool in the
  catalog, no parked ask, no forced continuation, and no
  settle-time rewriting of transcript rows. Tool catalogs, prompt
  shapes, and transcript rows are byte-identical to the setting being
  `off` apart from the boundary's own downstream effects.
- Delegate transcripts lose the accepted/refused handoff tool rows for
  new rollovers; the durable checkpoint record on the parent `Task` row
  remains the delegate handoff's visible evidence, and historical rows
  keep rendering.
- Users who never enable either setting see no change at all. Users who
  enabled the ADR 0356 main setting keep the same setting, threshold
  arithmetic, and install shape; only who authors the text stops being a
  tool call.
- ADR 0355's retirement stands with one named exception. Anyone reading
  "no summary is ever generated for the main session" in older text
  should now read it as narrowed by this record.

## Evidence

Final validation recorded 2026-12-24. Landing remains pending a separate
decision; nothing here claims the change is approved to land.

- Tested source: worktree `pi-desktop-runtime-owned-handoff`
  (session-relative evidence label; no machine-specific path recorded),
  HEAD `09943d74ca2c7818187f42d5e11612cd7d20d7e7` — the requested local
  development base, `jorkey/integration`. The `RESULT` provenance field
  `Base: origin/main e98d83a05f7ed048a1d54611e169dca450b59579` is a
  comparison base only and must not be read as the development base.
  Runtime source digest `bb353cef…` (coordinator digest,
  runtime/E2E excluding docs) predates final script-only harness fixes
  (`restart-immediate.mjs`, `summary-failures.mjs`) and the script-only
  eighth-mode addition (`delegate-self-handoff.mjs`); the new script
  source digest will be recorded by the final inventory. Executable
  artifacts were unchanged by those script-only changes: the built
  desktop main bundle sha256
  `f2c34ac7a41c2154509304e5e345f6f96f0001e8529042f76c6d4f35f2fce556`,
  host-core sha256
  `e7c23e4dae3e90c852ac5ba6ffd1ee85d40979ced21e61b0e28d0ff22aba2bc9`,
  renderer index sha256
  `bf4e31257d9bb6cfc97d5a46a7bade8eb3b4741cfd792410698c7047378fb604`.
- Implementation: runtime-owned handoff in
  `packages/agent-runtime/src/runtime-handoff.ts` (new shared helper)
  wired into the main and delegate lifecycles in `runtime.ts` /
  `subagent.ts`; no settings, schema, IPC, or persisted-format change.
- Checks (final source): `pnpm build:js` PASS; Desktop `typecheck`
  PASS; Desktop `lint` PASS; agent-runtime 2247 tests + shared 1602 +
  i18n 28 = 3877 tests PASS. The settings Electron suite (5 tests)
  passed earlier on the same feature branch. The eighth-mode scenario
  is a script-only addition with no runtime change, so these gates
  are unchanged.
- E2E (built app, offline, loopback scripted model only; darwin-arm64,
  node v24.12.0, Electron 43.6.0; no user instance or data, no paid API,
  no network, no `verify:ui:*`): all 8 suites PASS on the final build —
  `main-self-handoff` (14 requests, 3 summaries; manual-rebuild
  projections both exclude the summary; Off delegate made 0 summaries);
  `percent-trigger` (0 summaries at the 100%/250k control, 1 summary at
  1%); `restart-immediate` (generation 1 restored, 0 summaries with Off,
  1 framed injection, undo restore installed); `delegate-running`
  (main summary while the gated delegate was alive, same delegation id
  delivered); `summary-failures` (cancellation: 1 held summary, no
  checkpoint, follow-up OK; malformed and HTTP-failure boundary runs
  [3,3] each — at most 3 raw sends per unchanged boundary — with no
  checkpoint); `anchored-rebuild`; `queued-anchored`; and the eighth
  mode `delegate-self-handoff` (PASS via `node
  scripts/e2e-context-lifecycle.mjs delegate-self-handoff`: main
  `off` / subagent `tool-calls=1` set through genuine settings IPC
  before the session opened; exactly one `Task`, one delegate `Read`,
  and one `TaskWait`; no-tool summary request @3 → delegated framed
  continuation @4 on the same model → report delivered @5 into the
  parent `TaskWait`; durable main-session `Task` row `handoffCheckpoint`
  accessible, count 1, generation 1). Full provenance:
  `$PI_SCRATCH_DIR/final-e2e/FINAL-RECORD.md` and
  `$PI_SCRATCH_DIR/final-e2e/delegate-self-handoff.log` in the run's
  session scratch record (session-relative labels; no machine-specific
  path recorded).
- Coverage boundary (superseded gap, now closed): `delegate-running`
  proves a *main* summary installing while a gated child stays alive and
  delivers under the same delegation id, but it did not prove the
  subagent-owned HTTP summary transport. The eighth mode above closes
  that gap end to end through the real Electron runtime over loopback
  HTTP: a child-owned summary fires, installs, and its report is
  delivered — so 8/8 final modes PASS.
- Unresolved: (1) an earlier documentation draft was
  mistakenly written into the original checkout and remains quarantined
  there for Steward-owned cleanup — it is not part of this worktree.
  No commit has been made.
