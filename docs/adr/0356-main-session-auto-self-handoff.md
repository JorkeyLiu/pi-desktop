# ADR 0356: Main-session auto self-handoff — the model hands off, the runtime installs the message-flow rebuild

- Status: Superseded by ADR 0357 (runtime-owned handoff summary request);
  retained as the historical record of the model-called protocol
- Date: 2026-12-23
- Deciders: PI-Desktop core
- Related: ADR 0344 (deterministic context rebuild and undo), ADR 0355
  (retire main-session summary compaction), ADR 0299 (delegate budget
  protection), `03-runtime/02-agent-runtime.md` §5.1c,
  `04-ux/06-settings-ia.md` (Agent settings)

## Context

ADR 0355 retired every main-session summary path and left the true hard
limit as the only guard: below it a turn proceeds unchanged, at it the turn
stops with an actionable `CONTEXT_TOO_LARGE` error, and the manual
deterministic rebuild is the remedy. That leaves a long-running main
conversation with no relief valve — the user must notice the inspector
figure, run `/rebuild` by hand, or lose the turn at the hard limit.

The first implementation of this ADR treated the threshold as a trigger to
install the message-flow rebuild automatically. That was the wrong
mechanism: a bare reprojection keeps the model's direct replies verbatim
but drops everything the model knows that it never said as a direct reply —
and, crucially, the model never gets to say what its future self needs.
The delegate side already has the correct shape (the delegate `SubagentHandoff`):
at a safe boundary the runtime *asks*, the model authors a free-form
handoff while it still has full context, and the next boundary installs
it. The main session gets an equivalent of that tool, not a threshold
triggered rebuild.

## Decision

- **Opt-in ask, model-authored handoff.** A new main-session-only setting
  (`AppSettings.mainSelfHandoff`, kinds `off` / `context-tokens` /
  `context-percent`) evaluated at safe boundaries measures the next-request
  occupancy with the runtime's existing calibrated estimate (system prompt
  and tool schemas included — the same estimate the hard-limit gate uses).
  Percent divides the **full** active model `contextWindow` (128k fallback
  when unreported), converted with `ceil(window × percent / 100)`; firing
  is `>=`. When the threshold is crossed, the runtime parks a transient
  request — one user-role message appended by `transformContext`, never
  written to `agent.state.messages` or the durable transcript. While the
  setting is `off` the tool below does not exist; absent means `off`, the
  exact behavior before this feature.
- **Dedicated `MainHandoff({handoff})` tool, delegate lifecycle.** The tool
  is present only while the setting is enabled (position-granted, never
  ordinary — delegates can never inherit it) and carries no host
  capability. It reuses the delegate lifecycle verbatim: the shared
  counters (`SubagentHandoffState`) and decision function
  (`decideSubagentHandoff`, driven with a context-tokens snapshot whose
  value is the resolved main threshold) keep the safeguards identical —
  at most 3 consecutive unanswered asks, 3 invalid submissions (either
  refusal layer), and 2 rollovers with no progress, with the two-tool-call
  rearm. Unrequested and duplicate submissions are refused without charge;
  a valid one parks and is installed only at the next safe boundary.
- **Prose canonicalization at settle.** The request tells the model to
  write the handoff as ordinary reply prose in the message carrying the
  call. A model may submit through the tool alone, though, and the tool
  executes *after* that message settles — so the settle path mirrors the
  call's own `handoff` argument into the frame/root row's text before
  either is appended or emitted (a frame that already carries the text is
  untouched). The raw transcript therefore holds the handoff as ordinary
  assistant prose exactly once, with no settled-row rewrite and no
  projector flag: a later manual rebuild keeps it in task flow (a process
  record) and drops it in message flow when tool activity followed it,
  by the generic final-answer rule — neither projector nor the response
  selector knows the tool exists.
- **Install = checkpoint first, then the rebuilt context.**
  `system + message-flow projection of the raw transcript after the
  latest real compaction + boundary notice + exactly the latest
  injection`, filed as the existing checkpoint family
  (`strategy: "task_flow"`, `rebuildMode: "message_flow"`, the fixed
  message-flow summary marker — no summary is ever generated). The
  injection reaches the model as a user-role message, exactly like the
  delegate summary, but is never persisted as a user row: its only home
  is the retained tail. The durable `details.mainHandoff` record is
  identity-only (`{version: 1, generation}` — never the body, so the
  text is not duplicated durably), which needs no schema change because
  checkpoint `details` is opaque on the host; its one job is seeding the
  generation count after a restart. Generation continues across restarts
  from the chain (max generation): only a record whose generation is a
  safe integer counts, and a legacy record's `text` (written before the
  identity-only shape) is still accepted but never read or trusted — a
  rebuild always reads the retained tail. A malformed or
  metadata-missing record never seeds a count; its generation label may
  restart from the valid records while the checkpoint's retained context
  stays safe. The inverse direction is likewise safe: an older app that
  requires `text` may fail to recognize a new identity-only record and
  restart its generation count at 1, but the retained tail — and
  therefore the replayed context — is unaffected either way. A
  restart replays the latest checkpoint plus the raw tail after its
  boundary. A failed checkpoint write installs nothing: the submission
  stays parked, a fingerprint of the boundary suppresses an
  identical-boundary retry, and the run continues on the context it
  had; a later boundary with new content retries the install. Neither
  the boundary notice nor the injected text is ever reabsorbed into
  the raw transcript as a user row: the absorb boundary provenance-
  matches replayed tail messages (multiset by role/timestamp/content)
  and skips them, so a later rebuild projects the raw rows only —
  the transcript's own record identity stays object-based.
- **No premature final answer.** A terminal turn that ends on an
  unresolved ask suppresses its `turn_end`/`agent_end` (the same pattern
  the provider-retry and silent-turn recoveries use) and forces exactly
  one bounded continuation per scheduled request, so the final-turn case
  reaches submit/install with no next user prompt. If the model again
  ends on text, the run ends normally with the ask charged — exactly like
  a delegate declining. `finishTurn` continues at most once per request
  for the same reason. A terminal boundary whose in-turn install
  soft-failed retries the install once: success arms the same bounded
  continuation over the rebuilt context; a second soft fail leaves the
  submission parked for a later safe boundary and ends the run normally
  — never silently dropped. Lifecycle discards are split: prompt reset
  clears the pending *request* (the ask) but preserves an accepted valid
  submission — including after a soft-failed install — so the next safe
  boundary can install it; explicit abort discards an uninstalled
  submission (a checkpoint already durably installed is unaffected);
  dispose clears the parked state with the runtime.
- **Manual operations keep priority.** A queued undo blocks advancing (and
  an undo above the threshold re-asks at the next safe boundary — the
  configured threshold working as set); a queued rebuild drains first,
  as callers already arrange. Pending steering defers an install until
  that input has landed, so the projection never races ahead of a direction
  the user already sent.
- **One checkpoint transaction for every main boundary.** Manual
  rebuild, undo, and main-handoff install all commit through a single
  checkpoint transaction: one capture yields one immutable view, pure
  preparation decides the retained tail, boundary, and source proof
  (stamped only when the source ends at the capture's own boundary;
  anchored plans file source-less) plus row provenance, and validation
  completes before anything persists — the sole commit is
  durable-before-install. The runtime boundary (never the lifecycle
  itself) arbitrates manual-before-auto ordering, so a queued manual
  operation drains before a handoff install advances. A
  cancellation-generation guard refuses a transaction before its durable
  append; an append already made is never rolled back, and the outcome
  reports the installed checkpoint as persisted. An idle immediate
  rebuild may fall back to the live snapshot (with a rebuild-only
  durable-user overlay inside the transaction view, never a hidden
  global overlay), while a queued drain and a handoff install are
  durable-required against the capture. Install contracts still differ
  by owner: manual operations emit their compaction events, while a
  handoff install returns a typed soft outcome and its submission
  stays parked on failure.
- **Settings timing matches a model switch.** The threshold is captured at
  launch and compared by the runtime's launch identity (`matches`): a saved
  change does not touch an in-flight request; the next prompt's launch
  recreates the runtime with the new threshold. There is no live setter.
- **Main session only.** The setting lives in the Agent settings page's
  primary-agent area, applies only to the main session, and is never
  inherited by delegates. The delegate self-handoff is unchanged.

## Consequences

- A user who opts in trades a model-authored rollover at their threshold
  for the previous run-to-the-hard-limit behavior. The same running task,
  delegations, and resources continue across an install — no restart, no
  fresh window, no summary.
- Original history stays immutable and available: the raw transcript is
  untouched (the settle-time prose amend happens before the row exists),
  and any handoff install can be undone or reprojected by a manual rebuild
  like any other checkpoint.
- Default-off means no behavior change for existing users or settings
  documents; the hard limit remains the only guard until a user chooses a
  threshold.
- The retired summary machinery stays retired: automatic relief is
  available again, but only as the model's own authored handoff installed
  over a deterministic reprojection.
