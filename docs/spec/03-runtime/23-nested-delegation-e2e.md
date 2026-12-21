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
(**`pnpm test:e2e:nested-delegation:fullstack`**,
`scripts/e2e-nested-delegation-fullstack.mjs`, scenarios F1–F10) crosses the
real host-core NDJSON/SQLite boundary into the real sidecar/runtime over
the production `@pi-desktop/host-runtime` transports (`HostProcess` +
`AgentSidecar`, bound through a recording link that asserts on the exact
host methods the sidecar proxied), with only the model transport and
launch configuration fixtured. A Level 1 PASS never substitutes for a
Level 2 result on the same behavior.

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
| F5 | Session `inherit`, global `defaultPermissionMode: ask` (written via real Host `settings.set`), Nexus permission omitted, leaf explicit `auto`; fresh write denied, then direct leaf resume approved | The `inherit` ceiling resolves the global default at admission inside the sidecar (projected `settings.get`): the fresh leaf `Write` prompts at the real Host and denial leaves no file; the approved resumed write lands (E, Security) |
| F6 | Session `inherit`, global `auto`, Nexus omitted, leaf explicit `auto` | Inherited global `auto` admits the leaf write with no Host prompt; the file lands (E, Security) |
| F7 | Session explicit `auto`, global `ask`, leaf explicit `auto` | The explicit session mode wins over the global default: no Host prompt, file lands (E, Security) |
| F8 | Session `auto`, global `auto`, leaf definition explicit `ask` | An explicit child `ask` stays restricted under an `auto` session: the leaf `Write` prompts at the real Host and denial leaves no file (E, Security) |
| F9 | Isolated session (`workspaceRoot` seeded at launch), Nexus omitted permission, leaf `Write`+`Edit` (cf. S11) | `worktree.delegate.create`/`settle` cross the production AgentSidecar proxy only: the leaf create carries the Nexus chain as owner, the leaf settles (merge) before the Nexus, the edited content reaches the Nexus branch tip first and then the isolated session-root worktree — never the main checkout (D, Security) |
| F10 | Isolated session; phase A delegation completes, then the user directly continues the leaf under an idle root and the sidecar child is SIGKILLed mid-run while the real HostProcess stays alive | Production settlement resets executing state to the authoritative empty set, wakes no ancestor, preserves the unsettled delegate worktree unmerged with its file intact, and leaves interrupted history (continuation present, no fabricated success); the dead leaf rejects steer/stop-as-running and resumes safely afterward (D, Security) |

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
| D. Workspace | S11 host stage; F9 production-sidecar nested worktree (leaf merges to owning Nexus worktree before the Nexus merges to the session root, asserted from proxied create/settle); `crates/host-core/src/session_worktrees/delegate/tests.rs` (real git worktrees, merge-to-owner, missing-owner fail-closed) |
| E. Tools and permissions | S7 cap, S8 exact-condition ask cap (S8-control is the explicit-ask precondition control), F2 real-Host prompt/deny on fresh + resumed leaf, F5–F8 global-default/`inherit` resolution and explicit-child cap at the real Host; shared permission-clamp tests in `nested-delegation.test.ts`; sidecar proxy projection/rejection unit tests in `agent-sidecar-host-proxy.test.ts` |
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

### Production sidecar boundary convergence — unit and fullstack green (2026-12-21)

- Tested source: main checkout @ `7e45267dd` plus the bounded sidecar
  convergence changes (`packages/host-runtime/src/agent-sidecar.ts`,
  `agent-sidecar-host-proxy.test.ts`, this fullstack harness) and the
  companion fix making the sidecar consumer read
  `defaultPermissionMode` (instead of the nonexistent `permissionMode`
  settings field). `pnpm build:js` rebuilt the shared dists together;
  the host-core binary matched the Rust source tree (no `crates/*.rs`
  newer than the binary), so no Rust rebuild was needed.
- Unit evidence (run): `agent-sidecar-host-proxy.test.ts` over a real
  stdio `AgentSidecar` — red before the projection (full settings blob
  crossed to the sidecar), green after: `settings.get` projects to
  `{ defaultPermissionMode }` only (absent/invalid omits the key),
  `worktree.delegate.create`/`settle` forward, `secrets.get` and
  `settings.set` reject with `-32601` and never reach the host link.
  Host-runtime typecheck passes.
- Fullstack evidence (run): `node
  scripts/e2e-nested-delegation-fullstack.mjs` — **29/29 PASS**
  (F1–F10, exit 0) over the production `HostProcess`/`AgentSidecar`
  transports with a loopback model and throwaway HOME/data/git state.
  F5–F8 cover the global-default matrix against the real Host
  permission boundary (inherit+ask prompts and denial leaves no file;
  inherit+auto and explicit-session-auto land without prompting;
  explicit child `ask` stays restricted under session `auto`). F9
  crosses `worktree.delegate.create`/`settle` through the real
  `AgentSidecar` proxy and observes the leaf content in the Nexus
  worktree mid-run before the upward settle (a successful settle
  retires the delegate row and deletes its branch). F10 SIGKILLs the
  sidecar child mid-continuation under an idle root with the Host kept
  alive: the fresh sidecar reports an empty executing set, wakes no
  ancestor, preserves the unsettled delegate worktree unmerged, and
  the leaf resumes safely. The Electron-main crash settlement that
  resets renderer-visible executing state is covered through the
  production wiring in a real Electron main process
  (`apps/desktop/test/sidecar-crash-electron-main.mjs`, 21/21 PASS):
  a real `AgentSidecar` child is SIGKILLed after a real stdio `status`
  frame, and the production `onExit` emits the authoritative empty
  status to the renderer sink — exactly once for an idle root (no
  forged turn, no error/`agent_end` envelope), alongside the existing
  `settleCrashedSession` finish for an active root turn, and with
  superseded-instance late frames/exits dropped. The red form
  (tracker feed + reset emission neutralized on the old exit path)
  fails exactly the reset assertions while the pre-existing
  active-turn settlement still passes. History derivation is proven
  against the existing renderer contract
  (`subagent-execution-view.ts`): with the captured empty authority a
  persisted `running` marker resolves to `aborted`, and settled
  snapshots keep their true outcome — no new persisted enum. The
  rendered dock pixels themselves remain renderer-owned and were not
  run here.
- Environment: macOS host checkout; loopback model only; throwaway
  HOME/data/git dirs; no real provider, no user instance.
- Not covered here: Electron UI / rendered permission dialogs. Level 2
  resolves real Host `permissions.pending`/`permissions.resolve` over
  NDJSON; the rendered prompt surface remains with the renderer's own
  tests. No `verify:ui:*` was run.

### Final validation coverage (bounded claim)

Results below are for the tree at the recorded HEAD with the local
toolchain; the full desktop suite was not run, so no whole-repo green
claim is made. Retry semantics are renderer-side intent pinning for
the current run only — no cross-app-restart exactly-once promise is
made. F10 leaves the delegate worktree unsettled by design: the crash
path never merges it and never wakes an ancestor. A root session on
`auto` follows the global default through the canonical permission
field; an explicit child `ask` still restricts under a session
`auto`, and a permission-mode change made mid-run takes effect from
the next turn, not the running one.

| Surface | Result | Real chain → observable assertion |
| --- | --- | --- |
| Level 1 in-process (`pnpm test:e2e:nested-delegation`) | 18/18 PASS | runtime + fixture host; S1–S11 scenario outcomes |
| Production fullstack (`pnpm test:e2e:nested-delegation:fullstack`) | 29/29 PASS (F1–F10) | production `HostProcess`/`AgentSidecar` over real Host NDJSON/SQLite; permission matrix F5–F8, real-proxy worktree F9, crash F10 |
| Ordinary subagents | 75/75 PASS | non-nested delegation paths unaffected |
| Isolated real Electron main crash settlement | 21/21 PASS | real Electron 43 main imports production `sidecar.ts`; real `AgentSidecar` SIGKILL → authoritative empty status → renderer derivation `running`→`aborted` (see above) |
| Desktop targeted (8 files) | 32/32 PASS | real store + picker pending badge; real compositor intent lost-ack across modes; authoritative empty status drives Dock hide / detail `aborted` |
| Receiver convergence (`delegation-convergence`, 13 tests) | PASS | actual `DesktopAgentRuntime` + `SubagentRun` loop: terminal/successor retry with the same id executes nothing new; a new id executes normally |

Boundary discipline for the lost-ack evidence: the renderer tests
use a fake IPC transport, so they prove only that the renderer emits
a stable intent identity; the backend loop tests separately prove
the receiver accepts that identity idempotently. These are two
different seams and are not claimed as one end-to-end
Electron→model lost-ack system test.

Final gates (all run, all pass): `pnpm build:js`; typecheck for
shared, agent-runtime, host-runtime, i18n, and desktop; `pnpm lint`;
package tests — shared 1610, agent-runtime 2165, host-runtime 191,
i18n 28. Rust: `cargo build -p host-core --locked` verified the
source-built host binary (sha256
`6c4ff80cdd52808bafa86231e5816d988fea46dd3207f8727edead3719dc034e`);
the Rust source is unchanged in this change set, so the final pass
reuses that build and does not re-run `cargo test`. Environment:
local macOS checkout, isolated data dirs, loopback model; no real
provider, no `verify:ui:*`, no user desktop instance.

The isolated Electron-main script is run by exact command, not by
test-runner collection (its name is not a `*.test.*` file and no
root test command collects it):

```bash
./node_modules/.bin/electron apps/desktop/test/sidecar-crash-electron-main.mjs
```

Not covered: rendered Electron UI (dialogs, Dock pixels) under
`verify:ui:*`; the full desktop suite; cross-restart retry
exactly-once; any automatic merge/wake on the F10 crash path.
