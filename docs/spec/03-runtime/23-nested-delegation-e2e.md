# Bounded nested delegation — runtime E2E scenarios (ADR 0353)

Deterministic, provider-mocked scenarios for bounded nested delegation.
The runtime-level suites drive the real `Task`/`TaskWait`/`TaskList`/
`TaskStop` tool surface and the `SubagentRun` loop seam (mocked providers,
no Electron, no paid APIs); host-core worktree ownership is covered by
Rust unit tests over real git worktrees.

## Scenarios

| # | Scenario | Where |
|---|----------|-------|
| 1 | Root spawns a leaf (ordinary flow unchanged); root spawns `nexus`, which receives delegation tools; `general` receives none | `packages/agent-runtime/src/runtime.test.ts` "bounded nested delegation (ADR 0353)"; `packages/shared/src/nested-delegation.test.ts` |
| 2 | Nexus spawns a leaf: leaf `Task` row's `parentToolCallId` is the nexus's spawning `Task`, `parentDelegationId`/`parentChainId` set, nested result delivered only to the nexus | runtime.test.ts (leaf linkage, scoped waiting/report routing) |
| 3 | Depth denial: delegating child spawning or resuming a delegate-capable definition is rejected | runtime.test.ts; shared `nested-delegation.test.ts` |
| 4 | Root `TaskWait`/`TaskList` see direct children only; nexus waits/lists only its own | runtime.test.ts (TaskList/TaskWait scoping) |
| 5 | Cascade stop: stopping the nexus settles its leaves; queued/retry/resume paths leave no orphans | runtime.test.ts (cascade stop); `subagent-control` cascade expansion |
| 6 | Direct-parent history: nested delegate's `ReadParentConversation` source is the nexus visible entries | runtime.ts caller visible-entries snapshot path |
| 7 | User steer on a nested target: accepted once, idempotent by `messageId`, intervention persisted and surfaced in owner-facing completion/wait/list metadata | runtime.test.ts (user steering any-depth) |
| 8 | User continue on a settled nested chain: reuses spawn/seed, idempotent, rejected while running; stale turn fails closed | runtime.test.ts (user continue) |
| 9 | Reload/history ownership: recovered nested rows keep `parentDelegationId`/`parentChainId` | `packages/agent-runtime/src/delegation-recovery.test.ts` |
| 10 | Nested leaf worktree merges into its owning worktree before the owner merges up; missing owner fails closed | `crates/host-core/src/session_worktrees/delegate/tests.rs` (`a_nested_leaf_merges_into_its_owning_worktree_before_the_owner_merges_up`) |

## Evidence record (2026-12-21)

- Tested source: working tree on `jorkey/integration` @ `59c183146` plus the
  uncommitted ADR 0353 diff (backend/runtime scope).
- Base: `59c183146`.
- Environment: local dev host (macOS). Mock providers/fixtures only; throwaway
  `HOME`/data dirs per suite; no user's live Desktop attached, no paid APIs.
- Host-core binary: `target/release/pi-desktop-host-core` built 2026-12-20,
  i.e. **before** the ADR 0353 Rust delegate-worktree changes in this diff;
  the Rust ownership behavior is therefore covered by the Rust unit tests in
  scenario 10 (and main's independent Rust gates), not by these E2E runs.
- Results:
  - `pnpm test:e2e:subagents` (`scripts/e2e-subagents.mjs`, headless
    protocol-level: real host binary over NDJSON RPC + real loader +
    mock-provider sidecar): **70/70 checks passed**.
  - `pnpm test:e2e:send-now-subagents` (`scripts/e2e-send-now-subagents.mjs`:
    production Composer queue slice + real Electron-main IPC registration +
    agent-host bridge + Rust host + agent sidecar, mock model transport):
    **PASS** (both checks). The harness fixture was missing the
    `announceAndEmit` registration dependency (pre-existing drift, unrelated
    to ADR 0353); it now supplies a fixture announce+emit (persist hook, then
    emit) so the production handler path executes.
  - Electron IPC gate tests for the new steer/continue routes
    (`apps/desktop/test/subagent-input-ipc-local-session.test.mjs`, real
    `registerAgentIpc` handlers with fixture host/sidecar): **7/7 passed** —
    local-session forwarding (trimmed id, expectedTurnId passthrough),
    unknown-session fail-closed, `remote:` prefix refusal, `native-pi:`
    prefix refusal, malformed-request rejection, host-error propagation.
  - Deterministic runtime suites (mocked `SubagentRun`/providers, not E2E):
    `runtime.test.ts` 382 passed incl. 7 new nested-delegation tests;
    delegation/subagent suites 150 passed across 8 files; shared
    nested-delegation/presets/definition/primary-agents 68 passed.
- `verify:ui:*` was not run (not requested); no suite here attaches to a
  user's live Desktop instance.
