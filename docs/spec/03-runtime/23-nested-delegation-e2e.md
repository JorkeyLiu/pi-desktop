# Bounded nested delegation — production-path E2E scenarios (ADR 0353)

Deterministic scenarios for bounded nested delegation at the lowest level
that actually proves each behavior — no Electron run per cell. The
production-path suite (`pnpm test:e2e:nested-delegation`,
`scripts/e2e-nested-delegation.mjs`) drives the real built
`DesktopAgentRuntime` and its real `Task`/`TaskWait`/`TaskList`/`TaskStop`/
`TaskSteer` tool surface against a deterministic loopback scripted model
(`scripts/e2e/nested-delegation-model.mjs`); only the model service is
scripted. There are no fake `SubagentRun` queues, no user's app, no real
provider or paid API, and no `verify:ui:*`. Tool side effects are real
filesystem writes in a throwaway git project; the host worktree stage (S11)
uses the real host-core over NDJSON with real SQLite and git worktrees when
a binary built from this source tree exists.

**Test assembly and the shipped catalog.** PI-Desktop ships exactly one
builtin subagent (`general`) and one builtin primary Agent (`default`); there
are no shipped builtin `nexus`/`main` presets. In this suite's scenario
labels, `Main` is the root session and `Nexus` is a *role name* for a
test-only delegating definition: the scripts inject definitions with
`source: "user"` and `canDelegate: true` through the runtime/launch
assembly seam, standing in for a user-defined global subagent document (the
adjustment a user's own `~/.agents/subagents/nexus` definition would take,
loaded by the existing user-document mechanism covered in
`subagent-definitions.test.ts`). They never rely on a shipped builtin
`nexus`, and no product catalog entry is added to make them pass. The same
delegation depth, reporting, and permission behavior applies when a real
user-defined delegating subagent (whatever its name) drives the chain.

Evidence levels are distinct and must not be conflated. **Level 1**
(`test:e2e:nested-delegation`, scenarios S1–S11) drives the real runtime
against a *fixture host boundary*: its `tools.execute` stub mirrors the
host permission-scope contract but is not the real Host process, so Level 1
is not full cross-process E2E. **Level 2**
(`pnpm test:e2e:nested-delegation:fullstack`,
`scripts/e2e-nested-delegation-fullstack.mjs`, scenarios F1–F4) crosses the
real host-core NDJSON/SQLite boundary into the real sidecar/runtime, with
only the model transport and launch configuration fixtured. A Level 1 PASS
never substitutes for a Level 2 result on the same behavior.

Accepted semantics under test (ADR 0353): one stable `delegateSessionId`
chain plus a `delegationId` run per launch; unified context/permission cap
(the child never exceeds caller authority); explicit `TaskWait` and
implicit finalization both make the owning parent model consume each child
report once; user resume of a leaf under completed ancestors runs
independently — it preserves logical parent context and permission and
never auto-wakes Main or Nexus; the concurrency cap is global across
levels; wait/list/stop/steer scopes are direct-child only; stops cascade;
the host records durable verified merge lineage behind the existing
`worktree.delegate.create`/`worktree.delegate.settle` RPCs with no blind
fallback to the session root; the subagent tab restores the shared Composer
(image pick/paste/preview, IME, autosize, send/stop) with
`attachments?: AgentPromptAttachment[]` on steer/continue guarded by
`expectedTurnId`. Unsupported main-model picker/queue surfaces are not
required by any scenario here.

## Production-path scenarios

| # | Scenario | Proves (acceptance) |
|---|----------|---------------------|
| S1 | Base Main→leaf, explicit `TaskWait` | Ordinary one-edge flow unchanged; report reaches a later Main model request (C) |
| S2 | Main→Nexus→two leaf branches, explicit wait | Synthesis unique marker observed in the actual Main request; leaf reports stay with Nexus; Nexus gets delegation tools, leaf none (C, E) |
| S3 | Nexus ends its turn without `TaskWait`; leaf settles after | Implicit finalization re-enters Nexus; Main consumes the synthesis, never the preliminary text (C) |
| S4 | Nested leaf `ReadParentConversation` | Direct-parent (Nexus) context only — Nexus marker present, root-only marker absent (C) |
| S5 | Root `TaskList` while a leaf runs under Nexus | Direct-child scoping / cross-branch refusal: root list names Nexus only, never the leaf id (C, E) |
| S6 | Root stops Nexus while its leaf is held in flight | Cascade settles the whole chain; `executingDelegationIds` empty, no orphans (C, H) |
| S7 | Nexus spawns 10 held leaves, then an 11th | Global cap refuses the extra launch with a coded message; no deadlock on release (E, H) |
| S8 | Session `ask`, Nexus permission omitted (inherit), leaf definition explicit `auto`; leaf writes fresh and after direct resume | Exact audited condition: the effective scope must cap the leaf at `ask` on both paths — the host boundary denies and no file lands. (Precondition control, not the audit condition: explicit Nexus `ask` — S8-control, scenario id `S8-control`) (E, Security) |
| S9 | User steer on the running nested leaf, then user continue after settlement | Stale `expectedTurnId` rejected; steer/resume idempotent by `messageId`; steer text consumed by the leaf; completed-leaf resume runs independently with Main/Nexus not auto-woken (C, D) |
| S10 | Dispose a runtime with a leaf in flight; reopen with its history | Restart: interrupted work recovers as `[]`-style history — no ghost worker run, no executing ids, recovered `TaskList` states the truth; legacy rows without parent fields recover as root-owned (F) |
| S11 | Real host: isolated session, Nexus delegate worktree, leaf delegate worktree under it | Leaf merges into the owning worktree first, owner then merges to the session root; post-parent-cleanup leaf continuation follows verified lineage or fails closed — never a blind root fallback (D, F) |

Fullstack (Level 2) scenarios — same scripted model, real Host/sidecar:

| # | Scenario | Proves (acceptance) |
|---|----------|---------------------|
| F1 | Implicit finalization across the real Host boundary (cf. S3) | Main consumes the Nexus synthesis (not the preliminary text) in an actual Main model request, and the leaf `Write` lands through the real host filesystem (C) |
| F2 | Session `ask`, Nexus permission omitted, leaf explicit `auto`; fresh + direct-resumed leaf writes (cf. S8) | The real Host prompts (`permissions.pending`/`permissions.request`); denying via `permissions.resolve` leaves no file on either path — actual approval/rejection at the Host permission boundary (E, Security) |
| F3 | Complete run, then real Host restart (same SQLite data dir) + fresh sidecar, then direct leaf resume (cf. S9+S10) | Post-parent-cleanup continuation resumes independently through the restarted Host; Main is not auto-woken; persisted SQLite history is intact (C, D, F) |
| F4 | Session `auto`: fresh leaf `auto` write lands, then session tightened to `ask` and leaf direct-resumed (no root prompt) (cf. F2) | Tightening caps the already-spawned leaf at the real Host: the resumed write prompts and is denied, no file, Main not auto-woken (E, Security) |

## Representative user paths (reused, not multiplied)

1. **Parallel investigation** — S2 (+ S5 scoping): Main fans out through
   Nexus to branch leaves and synthesizes; also the existing
   `pnpm test:e2e:subagents` ReadParentConversation variants.
2. **Code change / correction with worktrees** — S11 (host merge lineage)
   plus `pnpm test:e2e:worktree-live` for the session-level journey; S8/F2
   cover the permission-capped correction path.
3. **Restart, next-day independent continuation** — S10 (recovery with no
   ghosts) followed by S9's completed-leaf resume under idle ancestors.

Electron/renderer cross-process evidence for the restored Composer and
direct-input IPC stays with the renderer's isolated test environment
(`scripts/e2e/subagent-direct-input*`, reserved to the renderer specialist);
this suite does not duplicate it.

## Lower-level coverage map (A–H)

| Acceptance | Where it is proven for nested delegation |
|---|---|
| A. App startup | `pnpm test:e2e:boot` (unchanged surface; nested delegation adds no startup path) |
| B. Model configuration | No new model surface: definitions ride the existing catalog (`packages/shared/src/subagent-definition.test.ts`, `nested-delegation.test.ts`); main-model pickers/queues are explicitly not required |
| C. Sessions and streaming chat | S1–S6, S9 above; `packages/agent-runtime/src/runtime.test.ts` "bounded nested delegation (ADR 0353)" and `delegation-recovery.test.ts` for linkage, scoping, cascade, and recovery at unit level |
| D. Workspace | S11 host stage; `crates/host-core/src/session_worktrees/delegate/tests.rs` (real git worktrees, merge-to-owner, missing-owner fail-closed) |
| E. Tools and permissions | S7 cap, S8 exact-condition ask cap (S8-control is the explicit-ask precondition control), F2 real-Host prompt/deny on fresh + resumed leaf; shared permission-clamp tests in `nested-delegation.test.ts` |
| F. Persistence | S10 restart recovery; `delegation-recovery.test.ts` historical `TaskList`/`TaskWait` reads; host delegate lineage rows in S11 |
| G. Plugin system | Unchanged surface; no nested-delegation scenario (plugins cannot join the chain) |
| H. Diagnostics | S6/S7 no-deadlock and no-orphan assertions; coded tool errors recorded in scenario output |

## Evidence record

### Baseline run — incomplete source, not a delivery gate (2026-12-21)

- Tested source: worktree `nested-delegation-convergence` @ `fd87aba32`
  (built `packages/agent-runtime/dist` as shipped in that tree).
- Base: `fd87aba32`.
- Suites: `PI_NESTED_DELEGATION_ONLY=<id> node scripts/e2e-nested-delegation.mjs`
  per scenario (concurrent specialists were still mutating runtime/Host/
  renderer, so the full suite was not run as one gate on a settled source).
- Environment: local dev host (macOS); loopback scripted model only;
  throwaway git projects per scenario; no user's Desktop, no paid API, no
  `verify:ui:*`.
- Results:
  - PASS: S1, S2 (both checks), S4, S5, S6, S7, S8-control (explicit Nexus
    `ask` precondition control only — this PASS does NOT cover the audited
    condition), S10 no-ghost-execution check, S9 stale-guard acceptance
    half. (S1/S2 re-spot-checked PASS after the S8 rewrite below.)
  - FAIL (exact-condition baseline, recorded 2026-12-21 on the same compiled
    `fd87aba32` dist): S8 with session `ask` / Nexus permission omitted /
    leaf `auto` — the runtime sent `permissionScope: "auto"` on both the
    fresh and the direct-resumed leaf `Write` (`writeScopes=auto,auto`),
    both files landed, neither was denied. This is the audited flaw
    reproduced at Level 1; the owning runtime/Host layers must clamp the
    scope against the session mode (or the session mode must reach the
    runtime), not the fixture.
  - NOT RUN: F1–F3 fullstack — no host-core binary built from this source
    tree, so `test:e2e:nested-delegation:fullstack` exits NOT RUN. It must
    run against a same-source binary before any fullstack claim; a
    different-source binary must not be substituted silently.
  - FAIL (baseline defects to fix in the owning layers, not accommodated
    here): S3 implicit finalization — prompt timed out (Nexus preliminary
    return does not re-enter and synthesize on this source); S9 steered
    text never appeared in the leaf's model requests and a completed-leaf
    `continueSubagent` was accepted but produced no resumed worker run
    within 10 s; S10 recovered `TaskList` answered "No subagents have been
    started in this session" for history that contains the interrupted
    delegation.
  - NOT RUN: S11 — no host-core binary built in this worktree at
    `fd87aba32` (`target/debug/pi-desktop-host-core` absent; the main
    checkout's binary is a different source and was not substituted).
    Alternative validation meanwhile: the Rust delegate worktree tests
    cited above. Remaining risk: NDJSON/SQLite merge-lineage behavior is
    unproven end-to-end until S11 runs on a same-source binary.
- The earlier ADR 0353 checkpoint evidence (2026-12-21, base `59c183146`:
  `test:e2e:subagents` 70/70, `test:e2e:send-now-subagents` PASS, IPC gate
  tests 7/7) remains recorded in git history for that source; it does not
  transfer to this tree.

### Final-source gate — PASS (2026-12-21)

- Tested source: worktree branch
  `jorkey/refactor/nested-delegation-convergence` @
  `fd87aba3257a37a3a57802a0c5ca30a90e151e37` plus the uncommitted
  convergence changes. Combined source manifest (apps/packages/crates/
  scripts + root configs; docs self-excluded) sha256
  `a71a39cd6a6e1e20eb8ff702bb5c914450ea056507c204e6b75a0f52c6dd30e3`
  (2822 files). It differs from the stage-1 manifest
  (`bc4a20ed0180e5f57c6c452577c31bc346901830ad8caaad29393cb7825a634e`,
  on which build/typecheck/lint/diff-check were green) only in
  `scripts/e2e-nested-delegation-fullstack.mjs` (harness persistence
  wiring, below); production source is identical — the production-only
  combined hash
  `aed2a37b079c84a8e9b8e42759150b8b575624cb1bae409f8f9c09ea61166a32`
  is the same in both manifests; only the harness script differs,
  hence the differing full-code hash above.
- Base: `fd87aba3257a37a3a57802a0c5ca30a90e151e37`.
- Suites and results (run sequentially on the tested source):
  - `pnpm test:e2e:nested-delegation` — **18/18 PASS** (S1–S11 including
    S8-control; exact-condition S8 caps fresh and direct-resumed leaf
    writes at `ask,ask` with no files; S10 recovered interrupted
    `TaskList`; S11 lineage-preserved continuation and owner-tip
    merge-back on the hash-pinned Host binary).
  - `pnpm test:e2e:nested-delegation:fullstack` — **14/14 PASS** (F1
    implicit finalization consumed once by Main via the real
    Host/sidecar path; F2 Host `ask` prompt + deny on fresh and
    direct-resumed leaf writes, no files; F3 post-restart independent
    leaf resume — Day-2 `ReadParentConversation` carries the Nexus
    marker/history and never the root-only marker, Main/Nexus request
    counts unchanged, unrelated commit intact; F4 fresh leaf `auto`
    write lands unprompted under session `auto`, then post-tightening
    resume prompts at the real Host and is denied, no file).
  - `pnpm test:e2e:subagents` — **71/71 PASS**.
  - `pnpm test:e2e:send-now-subagents` — **PASS** (both scenarios).
  - `node scripts/e2e-subagent-parent-error.mjs` — **ok** (error, abort,
    stop, and direct modes each resume 2/2 delegates, 0 rejected).
  - Workspace gates (coordinator-run on the same tested source,
    recorded here, not re-run in this E2E gate): all 12 packages
    covered — agent-runtime 2124 pass, shared 1606 pass, Host Rust
    1203 pass / 6 ignored; desktop 5381 pass / 11 fail / 2 skip of
    5394, the 11 failures classified known-baseline. The desktop suite
    is therefore NOT all-green, and this record does not claim
    whole-repo readiness. The rendered Electron shared-Composer user
    path was explicitly rerun green (1/1).
- Environment: macOS dev host; host binary built from this source tree
  (`target/debug/pi-desktop-host-core`, sha256
  `eb41cbefec693cdae9b754bbf583434f762b0b82f466f93a343916b5b9aedbc9`,
  Host schema v26); loopback scripted model only; throwaway
  HOME/data/git under the system temp directory; no user's Desktop,
  profile, or paid API; no `verify:ui:*`.
- Permission seeding under test: Level-1 S8 passes the actual session
  mode via the `sessionPermissionScope` launch option; fullstack F2/F4
  read the persisted Host session `permissionMode` (`session.get`) and
  supply exactly that validated value at launch, as production launch
  does. The effective scope is the stricter of session seed,
  logical-parent chain ceiling, caller, and definition, for fresh
  spawns and resumes alike.
- Baseline → green: the `fd87aba32` baseline failures above (S3, S9,
  S10, and exact-condition S8 `auto,auto`) are all green on this source.
  The intermediate provisional reds are resolved and superseded: the
  sidecar/Electron lazy continue-launch landed (superseding the earlier
  "No active runtime" F3 red; no prompt/prelaunch workaround was added);
  the subsequent F3 `DELEGATION_NOT_FOUND` was a harness persistence gap
  — the fixture bridge-ingested events but never ran production
  `persistAgentEvent`, so no `Task` rows reached Host SQLite for the
  post-restart runtime to rebuild chains from — fixed scripts-only by
  mirroring Main's real `PersistenceOutbox` + `createEventPersistence`
  wiring (the earlier F4 fresh-`auto` anomaly was likewise a fixture
  script-swap sync race, fixed by stage-sync waits; no assertion was
  weakened in either fix).
- Scope of this record: the five E2E suites above were run in this gate
  on the tested source; the workspace/package gates are coordinator-run
  results recorded above, not re-run here. No `verify:ui:*` was run in
  this gate.
- Known residual compatibility: schema-v26 legacy transcript rows
  without delegation lineage rebuild no chain, so continuing such a
  delegation is rejected fail-closed (`DELEGATION_NOT_FOUND`) — never a
  blind fallback to the session root (cf. the S11 post-cleanup
  fail-closed check). Recovered parent context is intentionally
  bounded: `ReadParentConversation` returns a paged, data-only parent
  window, not the full transcript.
