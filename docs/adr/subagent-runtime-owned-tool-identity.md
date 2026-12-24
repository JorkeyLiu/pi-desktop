# ADR: Runtime-owned execution identity for subagent tool calls

- Status: Accepted for implementation (implemented in the
  `jorkey/refactor/runtime-owned-handoff` worktree; landing/E2E validation
  owned outside this record)
- Date: 2026-12-24
- Deciders: PI-Desktop core
- Related: ADR 0062, ADR 0089 (subagent delegation), ADR 0357 (runtime-owned
  handoff), `03-runtime/02-agent-runtime.md` §5f.5

## Context

Inside a delegate run, every execution-side surface keyed on the provider's
raw tool-call id: emitted lifecycle events, scoped-tool owner/permission/
worktree/call-context maps, `afterToolCall`, TaskWait receipt registration,
nested `Task` parentage, persisted rows, checkpoint `throughRowId`
boundaries, and delivery receipts. Providers (observed with Responses
composite ids) may re-issue the same raw id in another run, or in a later
turn of the same run, for a different call with different name/arguments.
Raw-id keying therefore aliases two different calls: maps overwrite or
clear each other's entries, receipts settle against the wrong call, rows
collide, and a restored conversation can pair a call with another call's
result. The raw id is provider property; the runtime cannot renumber it in
the live conversation without breaking signatures and provider pairing.

## Decision

Each `SubagentRun` owns one tool-identity registry
(`packages/agent-runtime/src/subagent-tool-identity.ts`), created at its
single construction point in `runtime.ts` and shared by the run
(`SubagentRun.toolIdentity`) and its scoped tools (`scopeDelegateTools`).

- The registry mints a fresh opaque execution id the first time a call is
  named — a preparation frame (by content-block index, so a mid-stream
  provider id correction keeps the position's execution id), execution
  start, or the scoped tool call itself, whichever comes first. Calls that
  never reach `execute` (validation/blocked/unknown) still mint at start.
- Every later frame of that call resolves through the binding. Emitted
  `tool_start`/`tool_update`/`tool_end` events, the `tool.execute`
  parameter, all owner maps (registered and cleared in `finally`),
  `afterToolCall` resolution, accepted-message (TaskWait receipt)
  translation, nested `Task` parentage, persisted rows
  (`id === toolCallId` = execution id), `throughRowId`, and delivery
  receipts all speak the execution id. The root/main session is unchanged
  and keeps speaking raw ids.
- The provider-to-execution binding resets at the run's next assistant
  `message_start`, **not** at `tool_end`. Inspector-verified pi ordering:
  all `tool_execution_end` events of a parallel batch arrive first, then
  result messages are pushed in order, and TaskWait's accepted message
  (still carrying the raw id) arrives after the end frame while its
  receipt was registered under the execution parameter. Deleting the
  binding at `tool_end` would orphan that translation. The
  execution-to-provider reverse lookup is retained for the run's life.
- Live provider objects are never mutated: raw ids, arguments, signatures,
  and tool/plugin return objects pass through byte-for-byte. The raw id
  crosses to persistence only as the trusted top-level
  `providerToolCallId` on the internal `tool_end` event and on the
  persisted delegate tool row. Nested `Task` rows built from
  delegation-message snapshots (immediate, progress, settlement) carry the
  same top-level field so snapshot overwrites cannot drop it; root `Task`
  snapshots carry none.
- Rebuild reads the field only from a trustworthy source:
  `providerToolCallIdForRow` (`transcript-row-messages.ts`) requires a
  subagent row bound to itself (`id === toolCallId`) with a non-empty
  trusted top-level value. It is never decoded (composite ids travel
  whole), never read from `details` or any tool-controlled string, and
  never honored on root or misbound rows. Both rebuild paths (delegate
  chain replay and session-transcript restore) share this one helper;
  `throughRowId` stays an execution id.

## Trade-offs

- Persisted delegate rows now carry opaque execution ids (longer, not
  human-meaningful). Row identity is runtime-internal; user-visible labels
  come from name/arguments, so no surface depends on the raw id shape.
- The reverse map retains one entry per call for the run's life. It is
  bounded by calls per run and discarded with the run — accepted instead
  of re-deriving or persisting a second mapping.
- Two calls sharing one raw id **within a single turn** remain unsupported.
  That is the provider protocol's own ambiguity; no FIFO ordering trick is
  faked. Across turns and runs the registry always mints fresh, which is
  the observed failure class.
- Provider signatures are not persisted anywhere (stuffing them into
  `details` or tool bodies was explicitly rejected). A restored
  conversation therefore cannot reproduce signature-carrying provider
  blocks a live continuation would keep. This residual fidelity gap is
  reported, not hidden; closing it would need a dedicated persisted field
  beyond this decision's scope.

## Compatibility

No legacy-data migration. Rows persisted before this change have no
`providerToolCallId`, so the rebuild helper never fires and they rebuild
exactly as before (execution id == raw id). The root session's rows,
events, and receipts are untouched. The only contract additions are
additive optional fields (`providerToolCallId` on the internal `tool_end`
event and on delegate tool rows); no plugin-facing contract changes.

## Risks

- Any new execution-side call site inside a delegate must resolve ids
  through the run registry; a raw-id shortcut reintroduces aliasing. The
  registry is the single authority and tests in
  `subagent-tool-identity.test.ts` pin the projections (prepare/start/
  update/end/execute/afterToolCall/accepted message), cleanup on throw,
  second-turn reuse, nested Task snapshots — creation from the delegating
  run's `tool_end` and every later Runtime `message_end` rewrite (progress,
  settlement for completed/failed/cancelled, rewrite-of-rewrite) — rebuild
  trust boundary, and composite-id restoration.
- E2E (nested delegation scenarios) is run outside this record; results
  must be recorded against the tree that actually ran them.

## Evidence

- `packages/agent-runtime/src/subagent-tool-identity.ts` (registry),
  `subagent-tool-identity.test.ts` (23 focused tests),
  `subagent-scope.ts`, `subagent.ts`, `runtime.ts`, `delegation-message.ts`,
  `delegation-ownership.ts`, `subagent-progress.ts`,
  `transcript-row-messages.ts`, `tool-args-preparation.ts`.
