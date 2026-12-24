# ADR 0358: Retire explicit delegate termination — passive text ends the delegate

- Status: Accepted (user-approved retirement). The removal — setting,
  UI, launch/sidecar forwarding, runtime continue-on-text path, and
  the `SubagentTerminate` tool — is present in the
  `jorkey/refactor/runtime-owned-handoff` worktree (uncommitted);
  this documentation sync does not claim any test or E2E result for
  it (see Evidence).
- Date: 2026-12-24
- Deciders: PI-Desktop core (user-approved)
- Supersedes: the delegate explicit-termination contract formerly stated
  in `03-runtime/02-agent-runtime.md` §5f ("Delegate explicit
  termination") and `04-ux/06-settings-ia.md` (the explicit-termination
  row); the `E2E-SUBAGENT-continue-on-text` scenario is retained as a
  retirement-compatibility record (see the E2E plan)
- Related: ADR 0357 (runtime-owned handoff; its durable-first install
  order is unchanged by this record), ADR 0279 (resumable delegations),
  `03-runtime/02-agent-runtime.md` §5f

## Context

Explicit termination let a program setting
(`AppSettings.subagentContinueOnText`) make a delegate keep running
after an ordinary text-only reply: the runtime attached a
runtime-owned `SubagentTerminate` tool, sent one transient reminder on
the next request, counted consecutive passive ends, and stopped a
delegate that would not call the tool alone with a protective guard
failure. The user approved retiring the whole mechanism. A delegate's
ordinary text is its report; a runtime that keeps asking for a tool
call after text-only turns only spends requests pressuring the model
to use one.

## Decision

- **The setting is gone.** There is no `subagentContinueOnText` in
  `AppSettings`, no Settings UI row or search entry for it, no
  settings-set validation for it, and no live setter. The value is
  carried by no launch path (Electron session launch, the headless
  launch resolver) and forwarded to no sidecar. A settings document —
  or a settings save, or a sidecar configure payload — that still
  carries the legacy field is accepted inertly: the field is ignored,
  never validated, never forwarded, and never takes effect; other
  fields in the same document are unaffected. Unknown settings fields
  already pass through host-core untouched, and there is no storage
  schema change or migration.
- **The tool is gone.** No delegate request declares a
  `SubagentTerminate` tool, no prompt names it, and no passive-end
  reminder or mixed-terminate feedback is ever sent. The sidecar
  configure path that applied the setting to live runtimes is removed
  with it; a configure payload still carrying the legacy field is
  ignored without error.
- **Passive end is the only text exit.** An ordinary assistant text
  turn with no tool calls and no new input ends the delegate run, and
  the last non-empty contiguous run of assistant text is delivered as
  its report — the behavior every delegate had before the setting
  existed. There is no reminder continuation, no consecutive-passive-end
  count, and no `SUBAGENT_PASSIVE_END_GUARD_EXHAUSTED` stop. Provider
  errors, aborts, and truncated responses keep their existing hard
  exits. Steering and user directions still enter at turn boundaries
  exactly as before; new input after settlement continues the chain
  through the ordinary resume paths (ADR 0279), never by keeping a
  settled run alive on text alone.
- **History stays readable.** Persisted `SubagentTerminate` rows from
  runs that already terminated keep decoding and rendering as before:
  only a persisted result recorded with `terminated: true` draws the
  static terminated line; preparing, refused, errored, or
  mixed-turn rows keep their ordinary tool-row rendering. No stored
  transcript is rewritten, and the historical tool name remains only
  as a read-side compatibility string (and its existing localized
  labels), never as a declared tool.
- **Report delivery in nested chains is unchanged by this retirement**
  except that it no longer interacts with any terminate turn: the
  shared chain-report supersession contract (ADR 0279 §16) — truly
  accepted successes supersede unconsumed ancestors at the root and at
  every delegating layer, automatic delivery selects the newest
  success, explicit by-id reads stay available, and failed or
  cancelled continuations never swallow history — stands as written
  there.

## Consequences

- Delegates finish the way they did before the setting existed: text
  ends the run and is the report. Models are no longer prompted to
  make a further tool call purely to end a turn on text.
- Settings documents written while the setting existed keep working
  untouched; the stale field is inert data, not an error, and may
  sit in the document indefinitely.
- Historical transcripts containing termination rows render exactly
  as before; no migration is needed or performed.
- The retired scenario `E2E-SUBAGENT-continue-on-text` is kept in the
  E2E plan as a retirement-compatibility record: its preconditions
  now describe the inert legacy field and the passive loop, not a
  toggleable mode. Runtime-layer tests that exercised the old tool
  are retirement-compatibility coverage until the runtime removal
  lands; this record claims no test or E2E result for the removal.

## Evidence

- Worktree state at recording (uncommitted, landing pending): the
  settings type, Settings UI and search, settings-set
  validation/forwarding, both launch paths, the sidecar
  launch/configure fields and its configure helper, the runtime
  `continueOnText` path, and the `SubagentTerminate` tool factory no
  longer exist in production code; the only remaining production
  mentions of the tool name are the read-side historical-row
  rendering (`SubagentTerminateRow`, `tool-display`) and its
  localized labels. Backward-compatibility tests assert legacy
  values are accepted but never forwarded
  (`apps/desktop/test/settings-roundtrip.test.mjs`,
  `apps/desktop/test/settings-subagent-live-forward.test.mjs`,
  `packages/host-runtime/src/launch-resolver.test.ts`), the rewritten
  runtime suite
  (`packages/agent-runtime/src/subagent-continue-on-text.test.ts`)
  covers passive termination and the inert stale option through the
  real `SubagentRun.run()` loop, and the historical termination row
  remains read-only
  (`apps/desktop/test/subagent-terminate-row.test.mjs`).
- No test, build, or E2E result for this removal is claimed by this
  documentation sync; the suites above are cited as the coverage
  that exists in the worktree, to be run and recorded by the
  landing validation.
