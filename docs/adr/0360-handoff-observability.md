# ADR 0360: Handoff observability — a live activity event and a narrow per-checkpoint summary read

- Status: Accepted — implemented in the production candidate and
  verified by final run `f382…` (all six E2E suites PASS; see
  `E2E-HANDOFF-observability` in `06-delivery/04-e2e-test-plan.md` for
  tested source/base/environment per §16.1). Clippy, formatting, lint,
  and desktop typecheck all exit 0. This claims the scoped E2E/gate
  evidence only — not a blanket full-cargo green (see the E2E record).
  Follow-up on HEAD `760b15668…` (runtime cancellation settlement): final
  validator `451…` COMPLETE — scoped FINAL PASS for that source only
  (root JS/lint/typechecks, six E2E suites exit 0, runtime 8 suites /
  154 tests; exact runtime `cancelled` proven deterministically, the
  Electron summary-failures UI check remains terminal-or-absent). Not a
  blanket full-suite pass (see the E2E record for rerun limits).
- Date: 2026-12-27
- Deciders: PI-Desktop core
- Amends: ADR 0357 (only its "no new surface" conclusion: the one internal
  per-checkpoint read and the one additive activity event below are
  admitted; every trigger, safeguard, install shape, and persisted format
  in ADR 0357 stands) and ADR 0175 (live status gains the dedicated
  `handoff_activity` event beside the `AgentActivity` phases that file)
- Related: ADR 0030/0049/0061/0064 (checkpoint compaction visibility),
  ADR 0171 (host-owned completed-turn token history), ADR 0175 (live agent
  activity status), ADR 0333 (durable installed delegate handoff
  checkpoint), ADR 0344 (deterministic context rebuild and undo),
  ADR 0347 (proven context checkpoints), ADR 0355 (retire main-session
  summary compaction), ADR 0357 (runtime-owned handoff),
  `03-runtime/01-ipc-protocol.md` §6/§7, `03-runtime/02-agent-runtime.md`
  §5.1c, `03-runtime/06-host-rpc-protocol.md` §Sessions,
  `04-ux/08-component-spec.md` §8.4a/§8.4b

## Context

ADR 0357 made handoff runtime-owned: at a safe boundary the runtime makes
one isolated summary request and installs the validated reply through the
existing checkpoint paths. The install is deliberately quiet. The main
summary lives only in the checkpoint's retained tail (the durable
`details.mainHandoff` record is identity-only), a delegate rollover adds
no transcript row, and new rollovers emit no checkpoint row.

Two observability gaps follow. First, the summary request can take real
time — provider latency, bounded retries behind a cancellable backoff —
while the transcript shows only the generic quiet-interval phases, so a
reader cannot tell a handoff is running from an ordinary model wait, how
many raw attempts remain, or whether a cancellation really discarded the
attempt. Second, once a main handoff installs, nothing in the transcript
tells the reader that the checkpoint below is a handoff (it files in the
manual-rebuild family, `strategy: "task_flow"`,
`rebuildMode: "message_flow"`), what it cost or saved, or what the
installed summary says — reading it would mean opening the retained tail,
which is model context, never display material. The delegate side has
the mirror problem: a runtime-owned rollover's only durable evidence is
the latest checkpoint record on the parent `Task` row (ADR 0333), so the
child transcript shows no row at the boundary it absorbed, while legacy
accepted `SubagentHandoff` calls still draw theirs.

## Decision

- **One additive activity event for a running handoff.** The agent event
  stream gains one transient event, `handoff_activity`, carrying a
  bounded `HandoffActivityStatus`, emitted only while a boundary's
  summary attempt is actually sending or retrying, plus exactly one
  terminal frame settling that attempt — for the main session and for a
  delegate alike. It deliberately does not ride the `AgentActivity`
  status phases: those phases explain quiet intervals of an ordinary
  turn and clear on the next assistant/tool activity, which would erase
  a handoff attempt mid-flight and could not settle it truthfully. The
  status carries only values the runner genuinely holds: a stable
  per-attempt `operationId` (minted once per boundary, reused by every
  retry and the terminal frame, so a renderer keys one activity row per
  operation and can never splice main and delegate attempts together),
  the owner (`main` or `delegate`; the envelope already carries session
  and delegation identity), the candidate generation the attempt would
  install (installed count + 1 — installed only when the terminal frame
  says `completed`), the real 1-based attempt number and its raw-attempt
  limit (the existing bounded budget — at most 3 sends per boundary,
  ADR 0357), and `startedAt`, the epoch-ms origin of the first send
  (elapsed is always derived from it, never a fabricated percentage).
  Main-owned frames additionally carry three optional, independently
  omittable numeric trigger-evidence fields, frozen once per operation
  and identical on its generating, retrying, and terminal frames:
  `thresholdTokens` (the actual resolved token threshold — a percent
  trigger reported in resolved tokens, never the stored percent),
  `estimatedContextTokens` (the decision occupancy the trigger decision
  and hard-limit guard actually used), and `latestMeasuredContextTokens`
  (the raw latest real provider usage participating in that estimate,
  absent when there is no anchor; a component readout consumers must not
  sum or reconcile against the other two). Delegate frames carry none of
  these fields and are unchanged; older producers omit some or all and
  older consumers ignore them. This is an additive narrowing of "only
  values the runner genuinely holds" to values the runner genuinely
  holds at the decision boundary — no threshold, retry, body, or
  persisted-format change (see "Nothing else moves").
  Boundaries that never send — below threshold, budgets spent, stale
  before send — emit nothing. The event is observability only — it adds
  no agent loop, no completion percentage, and no change to
  Stop/abort semantics — and it is never persisted as a transcript row
  and never carries summary text.
- **Terminal truth, not a spinner that outlives its attempt.** Exactly
  one terminal frame (`completed` | `cancelled` | `failed`, with its
  `disposition` — `installed` | `failed` | `cancelled` | `stale` |
  `disposed` — its `endedAt`, and for `failed` only the runner's short
  reason category) settles each operation at its real outcome: a durable
  install (`completed`, `continued: true` — the same run continues
  automatically on the new context, and after which the checkpoint's own
  row, below, is the standing evidence), retries exhausted, a
  deterministic failure, cancellation (abort, `TaskStop`, or dispose
  before the commit discards the attempt, per ADR 0357), or a stale
  result rejected before commit. A stop landing after the commit point
  is still `completed` — committed work is never reported cancelled —
  and no frame ever claims an install a refused durable write did not
  make. A pre-commit refusal settles as cancelled/stale/disposed only
  when the owner explicitly types it — the main checkpoint
  transaction's cancelled outcome through its runtime adapter, or a
  delegate's pre-write freshness gate
  (`{installed:false, reason: cancelled|stale-identity|disposed}`) —
  discarding the attempt uncharged (the failure streak neither charged
  nor reset, no checkpoint); a plain refusal or throw is a genuine
  failed install charged once, never reclassified as cancellation
  from a later signal state. A delegate's installed checkpoint additionally persists the
  lightweight `handoffActivity` timing record (started/ended, sends,
  limit — numbers only, never a second copy of the summary) beside its
  ADR 0333 record.
- **The mark names a main handoff by identity.** `compaction_end.mark`
  and the persisted checkpoint mark gain one optional field,
  `mainHandoff: { version: 1, generation }`, read from the checkpoint's
  `details.mainHandoff` record with the same structural validation the
  shared contract already applies there (safe-integer generation ≥ 1;
  a legacy record's `text` is accepted and never returned). Absent on
  every other family — manual rebuilds included, even though a main
  handoff files in the same `task_flow`/`message_flow` family. This is
  additive metadata on an existing event and record; no persisted format
  changes, and an older renderer simply keeps drawing the rebuild row.
- **One narrow, internal, per-checkpoint summary read.** Electron main
  (thin orchestrator) forwards one new internal host read,
  `session.getHandoffSummary`, exposed to the app renderer as
  `pi-desktop/session/get-handoff-summary`. Its only arguments are the
  checkpoint's identity — `{ sessionId, checkpointId, generation,
  throughMessageId }` — and its only answers are `null` or that exact
  identity (minus the session, which the caller already pinned) with
  the summary `text`. The host answers only when every part validates
  against durable state it already owns: the checkpoint is the requested
  one and a member of a validated projection the host already serves —
  first the primary active chain (`active_compactions`: main-fast
  validation, with the full mixed read for legacy proofs — the same
  projection `session.getContextState` serves, in filing order, so every
  still-valid generation there, not only the latest, is eligible), and
  only when the primary chain does not carry the requested checkpoint,
  the full-live projection `session.get` serves its marks from
  (`TranscriptPreimage` `live_records` → `project_compactions` — the same
  membership that produced the visible mark). The fallback alone is not
  the root fix for the delegate-running case it was added for: a
  checkpoint's prefix digest is captured against the raw durable line
  while a covered `Task` row still reads `running`, and the legitimate
  settlement snapshot afterwards replaces that live row — so both the
  main and full-live projections previously rejected the filed
  checkpoint as stale and the visible mark read `null`. The root remedy
  is in checkpoint-proof resolution itself (`resolve_chain_with_overlay`):
  a source proof validates when its digest matches either the live slice
  or the deduped raw derivation of the same current durable transcript
  line, while base-chain, through-anchor, and first-kept structure are
  still judged on the live slice. The snapshot overlay only replaces a
  running `Task` row at settlement for the same `(callId, delegationId)`
  — it never inserts, deletes, or reorders rows — so both derivations
  name the same line (tampering with durable bytes changes both and
  still rejects); capture and candidate verification are unchanged, and
  undo semantics are unchanged. This fallback is a compatibility guard,
  not a widening: it reaches no arbitrary persisted record — a record
  dropped as stale by that same full-live projection, including one an
  undo/restore filed after it displaced, is absent there too — and in
  either chain its
  `details.mainHandoff` identity is valid with exactly the requested
  `generation`, its filed boundary is the requested `throughMessageId`,
  and its retained tail's last message is the user-role main-handoff
  injection opening with the exact `[main-session handoff <generation>]`
  framing line, a blank line, and a non-blank payload. The returned
  `text` is that payload with the framing stripped; any mismatch —
  unknown session, stale checkpoint, wrong generation or boundary, or
  framing/payload that does not match — answers `null`,
  never a best-effort extract. The legacy `text` body on pre-identity-only
  records is never authoritative (ADR 0357) and returns nothing the tail
  does not validate. No retained tail, no messages, no full source, and
  no summary marker cross this boundary — one checkpoint, one text, or
  null. The read is Electron-main-internal: it is not added to any plugin
  allowlist, plugin host service, or extension surface, and plugins gain
  no way to read a handoff summary through it.
- **Lazy, collapsed, and never re-persisted in the renderer.** The main
  transcript draws a handoff checkpoint row (component spec §8.4a) whose
  identity and recorded usage estimate come from the mark alone; the
  summary text is fetched through the read above only when the reader
  expands the row, rendered as safe Markdown through the renderer's
  existing sanitized path with a copy control that copies the whole
  text, and the row is collapsed by default. Collapsing and reopening
  re-reads or retains the fetched text in memory only — reopening is
  never empty while the read validates — and the renderer never writes
  the summary back: no transcript row, no settings field, no durable
  copy. The summary's one durable home stays the checkpoint retained
  tail (ADR 0356/0357).
- **Child rows only at actual boundaries.** Inside a delegation's
  transcript, a runtime-owned rollover draws the same checkpoint row at
  its actual boundary — after the last persisted child row the installed
  context absorbed (`throughRowId` of the installed record) — and legacy
  accepted `SubagentHandoff` calls keep drawing theirs exactly as
  today, numbered together by transcript position. No row is invented
  for a boundary no durable record names, and no absorbed history is
  replayed to fabricate one. In the parent transcript the evidence
  remains what ADR 0333 already persists: only the latest installed
  checkpoint record on the parent `Task` row — one real generation, its
  real boundary — never a reconstructed history of earlier generations
  the parent record does not carry.
- **Nothing else moves.** Thresholds, settings shapes and defaults,
  retry classification and budgets, the shared failure streak, install
  shapes, undo/rebuild semantics, and every persisted format are
  unchanged (ADR 0355/0357) — the one new persisted datum is the
  delegate timing record's additive optional field, absent on every
  pre-existing record. While a handoff setting is `off` no summary
  request runs, no `handoff_activity` frame is emitted, and no row or
  read appears: exactly the pre-feature behavior.

## Consequences

- A running handoff is distinguishable from an ordinary model wait and
  from a provider retry, with its real attempt count and limit keyed by
  operation, and it settles in exactly one terminal frame — installed,
  failed, cancelled, stale, or disposed — so the row never claims work
  that is no longer running or an install that never committed.
- A main handoff checkpoint is recognizable in the transcript by
  identity, states the reduction its own recorded estimate proves (and
  nothing when it recorded none), and opens — lazily, on demand — to the
  exact summary that was installed, without the renderer ever holding a
  second durable copy or the host ever serving model context as display
  text.
- The summary read is a new, deliberate exception to "summaries never
  cross a process boundary as text": it is fenced by exact identity,
  validated projection membership (primary active chain, with the
  same-membership full-live fallback only when it is absent there),
  exact identity, and exact tail framing, and it fails
  closed to `null`. Plugins and extensions receive nothing.
- Older builds keep working both ways: an older renderer ignores the
  new mark field and phase; an older host rejects the unknown read and
  the renderer keeps the collapsed row with no body rather than
  inventing one.

## Alternatives

### Infer the handoff from the rebuild family

Rejected. A main handoff files as `task_flow`/`message_flow`, the same
family a manual message-flow rebuild used to record, so family alone
cannot tell the reader which checkpoint was an automatic handoff, nor
name its generation. The identity field already exists durably; copying
its validated projection onto the mark is the smallest honest signal.

### Ship the summary text on the mark or the session detail

Rejected. The mark rides a stream event and the detail rides every
session open; either would push a full summary through paths sized for
counts and identities (the reason the record itself is identity-only),
and would materialize every generation's text whether or not anyone
reads it. The per-checkpoint read fetches exactly one validated text,
only on expansion.

### Let the renderer read the retained tail itself

Rejected. The retained tail is model context owned by the host's
validated checkpoint projections; serving it to the renderer would expose the
whole projection (and the boundary notice machinery) as a display API
and invite a second, divergent extraction of the framing. The host,
which already validates the chain, extracts the one text or answers
null.

### Reconstruct child handoff history in the parent

Rejected. The parent `Task` record is monotonic and carries only the
latest installed checkpoint (ADR 0333). Synthesizing rows for earlier
generations in the parent would fabricate boundaries no durable record
names; earlier boundaries are visible only where they actually happened
— inside the child's own transcript.
