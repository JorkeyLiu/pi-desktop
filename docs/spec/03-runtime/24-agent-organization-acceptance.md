# Acceptance checklist — unified agent definitions and organization (ADR 0354)

Status: **record only.** This document records the baseline, what has been
verified in stage 1 (shared contracts), the stage 2–4 work, and the dedicated
product E2E run recorded in the E2E section below (run16/run17/run18,
2026-12-22). It
does not claim overall completion. A scenario is marked done only with
evidence recorded here, with its evidence type named (product E2E vs
unit/contract vs runtime integration); everything without such evidence is
pending / NOT RUN.

## Baseline

- Tested source (stage 1): `packages/shared` only, on top of base commit
  `1d38b5a5f` (working tree clean at task start).
- Base: `1d38b5a5f`
- Environment: host development checkout, Node/pnpm toolchain already
  provisioned; no dependency install performed, no second environment created.

## Stage 1 — shared contracts (this stage)

Done and verified by automated tests/typecheck in `packages/shared`:

- [x] Single `AgentDefinition` contract: stable machine `id` (primary grammar,
  ≤64 chars, reserved ids rejected), display `name` not used as a key,
  `description`, `prompt`.
- [x] `tools` three-state: `"*"` (all applicable ordinary environment tools,
  excluding Task/delegation and execution-position control tools), explicit
  list (possibly empty), no `inheritTools`.
- [x] Unified object model pin `model?: { providerId, modelId }`; compact
  `provider/model` frontmatter accepted by the parser and normalized to the
  object form. `fallbackModels`, `thinkingLevel`, `maxTokens` present.
  Transitional `idleTimeoutSeconds` / `maxDurationSeconds` only because
  current cross-domain seams consume them; not expanded in this stage.
- [x] Provenance along the existing Primary seam: `scope`
  (`builtin|global|project`), `projectPath`, `source`, `enabled`,
  `enabledSource`, `globalEnabled`. No `canDelegate`, `permission`,
  `availability`, `parent`, or depth parameter on the definition.
- [x] Independent global `AgentOrganization { parents: Record<childId, parentId> }`:
  strict single-parent forest, dangling references to missing/disabled agents
  allowed, registration validation over all mapped ids rejects invalid ids,
  self-parent, and long cycles.
- [x] Descendant computation relative to the current project's enabled set:
  a missing/disabled intermediate node blocks penetration to its subtree;
  caller-relative strict descendants only; cycle-safe.
- [x] Builtins only `default` and `general`; initial organization
  `general -> default`; an explicitly saved empty organization is truly empty.
- [x] RPC method names locked: `agents.catalog`, `agents.list`,
  `agents.read`, `agents.create`, `agents.update`, `agents.remove`,
  `agents.setEnabled`, `agents.resetEnabled`, `agents.transfer`,
  `agents.organization.get`, `agents.organization.set`. Old dual-family RPC
  names are not part of the new contract.
- [x] Typed IPC channels added (`pi-desktop/agent/...` catalog/list/read/
  create/update/remove/setEnabled/resetEnabled/transfer/organization plus the
  `changed` event). Old channels retained temporarily for sequential
  migration (see removal checklist); no permanent compatibility layer.
- [x] `resolveAgentLaunch` semantics: direct id resolution (never by display
  name), disabled/missing fallback to the enabled default row or the builtin
  default, never a blank prompt.

Evidence (stage 1):

- `pnpm --filter @pi-desktop/shared exec vitest run src/agent-definition.test.ts src/protocol.test.ts` — PASS.
- `pnpm --filter @pi-desktop/shared typecheck` — PASS.
- `ModelSelectionSource` (`"user" | "agent" | "default"`, nullable) added
  beside `providerId`/`modelId` on `SessionSummary`, in
  `AgentSteerRequest.modelSelection`, and as the same-named passthrough on
  scheduled-task run params; `isModelSelectionSource` accepts only the
  three known values. Serialization tests:
  `pnpm --filter @pi-desktop/shared exec vitest run src/model-selection-source.test.ts` — PASS.
- `pnpm --filter @pi-desktop/shared test` — PASS (127 files, 1631 tests).
- Module split (no interface change): `agent-definition.ts` is now a
  27-line entry barrel re-exporting `agent-definition-types.ts` (202 lines:
  types + RPC surface), `agent-tools.ts` (118: id/enablement/tool
  resolution/bounds), `agent-definition-parse.ts` (294: document parser),
  `agent-organization.ts` (175: forest validation/descendants), and
  `agent-launch.ts` (105: builtins + launch). Export-name parity against the
  pre-split file verified identical (80 exported names); existing import
  paths unchanged.

## Stage 2 — Rust host-core

- [x] `agents.catalog/list/read/create/update/remove/setEnabled/resetEnabled/transfer`
  and `agents.organization.get/set` RPC implemented; old dual-family RPC removed.
  (Evidence: product E2E run16 — SO-CREATE / SO-COPY-AS-MINE exercise
  create/list/read/remove through the real Main → Host RPC path; see E2E below.)
- [x] Catalog scan along the Primary seam (`~/.agents/agents`, project
  `.agents/agents`) with scope shadowing and enable provenance semantics.
  (Evidence: product E2E run16 — SO-CREATE / S4-DISABLED-NEXUS for catalog and
  enable/disable in the isolated HOME/project; scope-shadowing edge cases are
  unit/contract evidence, stage 1 above.)
- [x] Organization persisted at `~/.agents/organization.json`; written through
  the same validation (invalid ids / self-parent / cycles rejected on write).
  (Evidence: product E2E run16 — SO-CREATE creates the organization through the
  Settings UI, restarts, and reopens it persisted; write-time validation rules
  are unit/contract evidence, stage 1 above.)
- [x] Initial organization `general -> default` materialized only when no
  organization file exists; explicitly saved empty organization stays empty.
  (Evidence: unit/contract tests, stage 1 above — not product-E2E-proven.)
- [x] Definition config files need no compatibility transition; user data and
  history records preserved.
  (Evidence: product E2E run16 — SO-CREATE / SO-COPY-AS-MINE round-trip across
  an app restart in the isolated profile; broader history-preservation edges
  are unit evidence above.)

## Stage 3 — agent runtime

- [x] Single spawn/admission path for root launches and delegation; the user
  can root-launch any enabled node.
  (Evidence: product E2E run16 — S2-DIRECT-INSPECTOR and S3-WRITER root-launch
  enabled nodes picked in the composer.)
- [x] Delegation admission = caller-relative strict descendants in the current
  project's enabled set; no penetration through missing/disabled nodes.
  (Evidence: product E2E run16 — S1-LAYERED admits descendants only;
  S4-DISABLED-NEXUS blocks dispatch through a disabled node; S5-DANGLING
  leaves a dangling parent untraversed with direct start unaffected.)
- [x] Task tools derived from reachable descendants / existing subordinates;
  `"*"` tool expansion excludes Task and position-exclusive control tools.
  (Evidence: product E2E run16 — S1-LAYERED / S3-WRITER wire tool sets; the
  `"*"` / non-ordinary exclusion contract is also unit evidence, stage 1.)
- [x] Chains deeper than two levels work; zero-tool coordinators work;
  concurrency is not hidden behind a depth cap.
  (Evidence: zero-tool — product E2E run16 S3-WRITER (`tools: []` completes
  directly; see the S3 assertion semantics in the E2E section). Deeper
  chains — product E2E run18 S7-DEEP5-PRODUCT (five-layer chain
  main -> nexus -> link-a -> link-b -> leaf with per-layer
  dispatch/synthesis, brief isolation, and a monotonic-depth dock; see the
  E2E section). The concurrency cap remains runtime-integration/unit
  evidence (`nested-delegation.test.ts`, stage 1 evidence above) — not
  product-E2E-proven.)
- [x] Model precedence: main-session explicit choice > launched agent default;
  a delegation call's own pin > session fallback.
  (Evidence: product E2E run16 — S6-MODEL-OVERRIDE: explicit root model
  override leaves agent pins intact and records the source.)
- [x] Permission = effective environment/session value only; no per-definition
  permission field. Tightening the session permission at runtime applies to
  new dispatches and resumes only: a delegate already running keeps the
  permission scope captured at its spawn until that run ends (consistent
  with ADR 0354, where permission is the effective session value at
  admission; the composer shows an "applies next turn" hint on switch).
  (Evidence: unit/contract tests — stage 1 above and `nested-delegation.test.ts`;
  no per-definition permission field exists in the contract. Not claimed as
  product-E2E-proven by run16.)
- [x] System prompt states launch facts only; it does not prescribe the user's
  working style.
  (Evidence: unit evidence — host prompt parity assertions migrated into
  `agent-definition.test.ts`, see Old-surface removal below. Not
  product-E2E-proven.)
- [x] Resume/ownership identity stable across organization edits; historical
  records preserved and readable.
  (Evidence: product E2E run16 — S4-DISABLED-NEXUS keeps historical `TaskList`
  management working while dispatch is blocked, and restores dispatch on
  re-enable; organization-edit ownership stability edges are
  runtime-integration/unit evidence.)

## Stage 4 — UI

- [x] Unified catalog/editor for all agents (no dual-pool UI).
  (Evidence: product E2E run16 — SO-CREATE / SO-COPY-AS-MINE create, copy,
  persist, and delete agents through the single Settings catalog/editor.)
- [x] Organization view/editor for the single-parent forest, including
  dangling references shown as such.
  (Evidence: product E2E run16 — SO-CREATE edits the organization in its
  Settings section across a restart; S5-DANGLING covers a legal dangling
  parent.)
- [x] Any enabled agent launchable directly from the UI.
  (Evidence: product E2E run16 — S2-DIRECT-INSPECTOR / S3-WRITER pick the
  agent in the composer and run it directly.)

## Old-surface removal (shared) — done this round, external refs inventoried

Shared-side removal is complete: `primary-agents.ts`, `subagent-definition.ts`,
and `subagent-presets.ts` (plus their tests) are deleted; the old frontmatter
fields (`canDelegate`, `inheritTools`, definition `permission`,
`availability`, `parent`, `tools: inherit`) exist only as diagnosed-and-ignored
retired keys in the one parser; the dual catalogs are gone (one
`AgentDefinition` pool, one `AgentOrganization`); legacy IPC channels
`subagent/*`, `primaryAgent/*`, and `primaryAgent/event/changed` are removed
from `protocol.ts`. Meaningful assertions from the deleted test files were
migrated into `agent-definition.test.ts` (pin spelling, fallback chain,
output-cap/timeout clamps, shadow-id launch, nameless/blank-prompt launch,
host prompt parity) and `nested-delegation.test.ts` (organization-derived
candidacy incl. >2-edge chains and missing-intermediate isolation,
delegation-tools exclusion, user-direct wire shapes). Generic constants were
re-homed under neutral names first: `AgentScope`, `AgentId`/`DEFAULT_AGENT_ID`
(session identity in `types/common.ts`), `BUILTIN_DEFAULT_AGENT_PROMPT`
(`agent-tools.ts`), `AGENT_THINKING_LEVELS`/`AgentThinkingLevel`
(`types/models.ts`), and execution constants in `agent-execution.ts`
(`agentModelKey`, `MAX_AGENT_CONCURRENCY`, `MAX_AGENT_PINNED_PROVIDERS`,
`MAX_RESUMABLE_CHAINS_PER_AGENT`, `MAX_RESUMABLE_LISTED_FILES`). Execution
records (`SubagentRun`, `Task` control channels) and session permission
scopes are not definition surface and remain.

External references still to migrate (reported, not edited here):

- `PrimaryAgentId` / `DEFAULT_PRIMARY_AGENT_ID` → `AgentId` / `DEFAULT_AGENT_ID`:
  `apps/desktop/electron/main/ipc/session-ipc.ts`,
  `apps/desktop/electron/main/remote/remote-transcript.ts`,
  `apps/desktop/electron/main/runtime/session-launch.ts`,
  `packages/agent-runtime/src/{native-pi-session,runtime,sidecar}.ts`,
  `packages/agent-runtime/src/runtime{-context-rebuild,-context-undo}.test.ts`,
  `packages/host-runtime/src/launch-resolver.ts`.
- `BUILTIN_PRIMARY_AGENT_PROMPT` → `BUILTIN_DEFAULT_AGENT_PROMPT`:
  `packages/agent-runtime/src/mode-prompts.ts` (+ test),
  `packages/host-runtime/src/launch-resolver.test.ts`.
- `BUILTIN_PRIMARY_AGENT_ID` → `BUILTIN_DEFAULT_AGENT_ID`:
  `packages/host-runtime/src/host-ports.test.ts`,
  `packages/host-runtime/src/launch-resolver.test.ts`.
  (Update: the Rust compat alias `BUILTIN_PRIMARY_AGENT_ID` in host-core has
  since been deleted outright; every production use names
  `BUILTIN_DEFAULT_AGENT_ID` (the same `"default"` value) directly.)
- `SubagentThinkingLevel` → `AgentThinkingLevel`,
  `SUBAGENT_THINKING_LEVELS` → `AGENT_THINKING_LEVELS`:
  `packages/agent-runtime/src/{runtime,subagent,subagent-model-binding,subagent-progress}.ts`,
  `packages/agent-runtime/src/delegation-recovery.ts`,
  `apps/desktop/src/components/settings/AgentEditorSheet.tsx`.
- `subagentModelKey` → `agentModelKey`:
  `packages/agent-runtime/src/{runtime,sidecar,subagent-definitions}.ts`,
  `packages/host-runtime/src/launch-resolver.test.ts`.
- `normalizeSubagentName`: `packages/agent-runtime/src/delegation-history.ts`,
  `delegation-recovery.ts` (runtime-owned helper, no shared replacement).
- `MAX_SUBAGENT_PROVIDERS` → `MAX_AGENT_PINNED_PROVIDERS`:
  `packages/agent-runtime/src/subagent-definitions.test.ts`;
  `DEFAULT_SUBAGENT_IDLE_TIMEOUT_SECONDS` → `DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS`:
  `packages/agent-runtime/src/runtime.test.ts`.
- Electron-local `PrimaryAgentFallbackReason` in
  `apps/desktop/electron/main/runtime/primary-agent-launch.ts` → shared
  `AgentLaunchFallbackReason` (`agent-launch.ts`).
- Script fixtures (final pass must not double-write):
  `scripts/e2e/composer-agent-layout.tsx`,
  `scripts/e2e/fixtures/composer-agent-layout-{api,store}.ts`
  (`PrimaryAgentDefinition`, `primaryAgentCatalog`),
  `scripts/e2e/tool-review-inline.tsx` (`subagentList`).
- Rust legacy RPC has migrated: `agents.update` / `agents.read` /
  `agents.remove` / `agents.setEnabled` in
  `crates/host-core/src/rpc/mod.rs` (~5313-5360) are now backed by the
  unified `st.agents`, with production callers in
  `apps/desktop/electron/main/ipc/agent-definition-ipc.ts`, and
  `crates/host-core/src/user_subagents.rs` is deleted. `agents.setScope`
  has no handler and no production or test consumers.
  `agents.disabledBuiltins` and `agents.active` likewise have no handler
  and no production callers; they survive only as test mocks
  (`jev-session-launch.test.mjs`, `isolated-session-launch.test.mjs`,
  `session-permission-scope-launch.test.mjs`), left unchanged in this pass.

Reveal: `IPC.invoke.agentReveal` (`pi-desktop/agent/reveal`) added in shared
with `AgentRevealParams`/`AgentRevealResult` reusing the `AgentRead`/`AgentTarget`
shape (`{ id } & AgentTarget` → `{ ok }`). No `agents.*` reveal RPC was added;
Electron resolves the path from the authoritative `agents.read` source and
checks it before `showItemInFolder` (host/Electron owner wires the handler).

## Final old-surface removal checklist

- [x] Shared: `PrimaryAgentDefinition`/`SubagentDefinition` parser+types and legacy IPC channels removed (Rust legacy RPC migrated to the unified `st.agents` surface — see inventory above).
- [x] Shared legacy IPC channels removed (see inventory above).
- [x] Shared: `PrimaryAgentDefinition`, `SubagentDefinition`, `UserSubagentRecord`,
  `UserSubagentInput`, `parseSubagentDefinition`, `resolveSubagentToolNames`,
  subagent presets, and old enable stores removed from shared.
- [x] Runtime `@deprecated` aliases removed from
  `packages/agent-runtime/src/subagent-definitions.ts`
  (`loadSubagentDefinitions`, `resolveSubagentProviders`,
  `subagentDefinitionDir`, `UserSubagentDocument`,
  `LoadSubagentOptions`): production callers now use
  `resolveAgentProviders` directly, and
  `git grep -n -E 'resolveSubagentProviders|loadSubagentDefinitions|subagentDefinitionDir|UserSubagentDocument|LoadSubagentOptions' -- ':!docs'`
  returns zero hits.
- [x] Dead in-runtime catalog loader removed from
  `packages/agent-runtime/src/subagent-definitions.ts` (`loadAgentCatalog`,
  `LoadAgentCatalogOptions`, `UserAgentDocument` and their file/org-file
  helpers): zero production callers (verified by repo-wide grep; only its
  own tests and one launch-path wiring assertion referenced it), and its
  merge semantics diverged from the host-core scan path, which is the sole
  catalog source. `resolveAgentProviders`, the builtin rows, and the
  definition directory helpers remain.
- [x] No permanent compatibility shim remains for the old surfaces (the
  `agents.active` / `agents.disabledBuiltins` test mocks noted above are
  unused branches in test doubles, not a production shim).

## E2E — product-path run (run16, 2026-12-22)

- Tested source: HEAD `1ce90cd8e` plus the uncommitted working-tree changes
  (the unified-agent rework, 246 `git status` entries at run time; no
  production code changed during the run).
- Base: `1ce90cd8e` (branch `jorkey/integration`).
- Suites: `scripts/e2e-agent-organization-product.mjs` (full run, exit 0;
  `PI_ORG_E2E_FORCE` not used) — **11/11 PASS**: SO-CREATE, SO-COPY-AS-MINE,
  S1-LAYERED, S1-DOCK, S1-LEAF-ISOLATION, S2-DIRECT-INSPECTOR, S3-WRITER,
  S4-DISABLED-NEXUS, S5-DANGLING, S6-MODEL-OVERRIDE, RENDERER-EXCEPTIONS.
- Result: PASS (11/11, exit 0). S3-WRITER assertion semantics: a `tools: []`
  writer is offered zero *ordinary* tools; execution-position tools
  (TodoWrite, asktool, ToolSearch, …) are exempt under the
  `AGENT_NON_ORDINARY_TOOLS` contract (`packages/shared/src/agent-tools.ts`;
  asserted in `scripts/e2e-agent-organization-product.mjs`, S3-WRITER). Any
  ordinary tool appearing on the writer's wire still fails the assertion.
- Environment: real built Electron Renderer + Preload + production Main +
  AgentSidecar + HostProcess + Rust/SQLite + Git, in an isolated temporary
  HOME/profile/dataDir. The only model mock is the loopback SSE fixture
  (`scripts/e2e/agent-organization-model.mjs`); the provider is seeded once
  through the Host RPC external boundary. Agent definitions and the
  organization are created only through the real Settings UI. No real
  provider and no user's running Desktop instance were used; no `verify:ui:*`
  was run.
- Remaining risk: behaviors not exercised by these 11 product scenarios
  (deeper-than-two-edge chains, the concurrency cap, permission resolution,
  prompt-content rules) rest on the unit/runtime-integration evidence named
  in the stage checklists above, not on this product run. Real-provider and
  user-instance behavior remains unverified.

## E2E — settings-layer extension (2026-12-22, run17)

- Tested source: HEAD `8327c37fb` (`jorkey/integration`) plus the pre-existing
  uncommitted audit-fix working tree (built bundle `apps/desktop/out` and host
  binary predate this task's edits; no product code was changed by this task —
  only `scripts/e2e-agent-organization-product.mjs`,
  `scripts/e2e/agent-organization-ui.mjs`, and this document).
- Base: `e98d83a05f7ed048a1d54611e169dca450b59579` (`origin/main`, as recorded
  by the runner's provenance capture).
- Suites: `scripts/e2e-agent-organization-product.mjs` (full run, exit 0, no
  `PI_ORG_E2E_FORCE`) — **16/16 PASS** in a single run: the 11 run16 scenarios
  plus SO-CYCLE-REJECT, SO-EDIT-CLEAR-RESTART, SO-GENERAL-TOGGLE,
  SO-DIAGNOSTICS, SO-PROJECT-SWITCH. `--check` PASS; edited scripts are
  biome-ignored by repo config (pre-existing), `node --check` clean.
- New-scenario evidence (all assertions product-visible UI/wire):
  - SO-CYCLE-REJECT: probed behavior is that cycle-forming parent options
    stay offered (`parentChoicesFor`), an `agent-org-issues` alert renders
    "Organization cycle: org-inspector -> org-nexus -> org-main ->
    org-inspector", and organization Save stays disabled. After cancelling,
    the three organization choices read back unchanged (No parent /
    Organization Main / Organization Nexus).
  - SO-EDIT-CLEAR-RESTART: Inspector edited via the real editor sheet
    (prompt appended marker, tools Read+Glob+Grep -> Read+Grep, model pin
    inspectorPin -> override); after an app restart the reopened prompt
    matches the edited text verbatim and the row meta reads
    `tools: Read, Grep`. Parent then cleared to No parent (root), restart:
    row shows no `Parent:` meta and the organization choice reads
    "No parent (root)". A direct Composer start then completes a real turn
    on the edited override pin with the edited persona on the wire, Read
    offered, Glob no longer offered, fixture content read.
  - SO-GENERAL-TOGGLE: with builtin `general` disabled, its row switch is
    off and the Composer picker option ids are exactly
    `[default, org-inspector, org-main, org-nexus, org-writer]`; after a
    restart `general` is still disabled and still absent; re-enabling
    restores it to the picker list. No RPC-layer persistence detail asserted.
  - SO-DIAGNOSTICS: four files seeded at the isolated HOME agents boundary
    (one missing-description, two same-id `org-diag-dup`, one well-formed
    neighbor), app restarted. The settings diagnostics note reads
    "3 agent definition notices; review the listed files" and its tooltip
    title carries one `path: message` line per problem — the malformed
    filename with `missing-description`, both duplicate filenames with
    `duplicate: agent id "org-diag-dup" ...`. The seeded neighbor row
    (`org-diag-neighbor`) renders enabled and the existing `org-main` row is
    unaffected. Seeded files are removed in a `finally` afterwards.
  - SO-PROJECT-SWITCH: probed reusable mechanism is the settings page's own
    project picker (`AgentProjectPicker` / `useAgentProjects`: current +
    registered projects), which scopes the catalog and every enable toggle.
    Project B was only *registered* (`projects.create` at a restart
    boundary); the app workspace stayed project A throughout — this is an
    in-app settings project-view switch, **not** a workspace switch and not
    the degraded cross-launch form. Evidence: writer enabled in both views
    at baseline; disabled while the B view is selected; flipping the picker
    to A shows it enabled again; flipping back to B shows it still disabled;
    the B override is cleared at the end (A view enabled).
- NOT RUN: none of the five new scenarios. The degraded cross-launch variant
  of SO-PROJECT-SWITCH was not run because the picker form proved feasible;
  it remains the fallback shape if a true workspace switch is required.
- Environment: macOS arm64, Node v24.12.0; real built Electron + production
  Main + AgentSidecar + HostProcess + Rust/SQLite + Git in an isolated
  temporary HOME/profile/dataDir; only model mock is the loopback SSE
  fixture; no real provider, no user's running Desktop instance, no
  `verify:ui:*`, no commit or push.
- Remaining risk: SO-PROJECT-SWITCH does not prove composer scoping under a
  changed app workspace (the picker switch is settings-view-scoped by
  design); diagnostics detail beyond the count is only carried by the note's
  tooltip title, exactly as production renders it. Everything else carries
  over from the run16 remaining-risk note above.

## E2E — deep chain + dock control + restart image continuation (2026-12-22, run18)

- Tested source: HEAD `8327c37fb` (`jorkey/integration`) plus the pre-existing
  uncommitted audit-fix working tree (built bundle `apps/desktop/out` and host
  binary predate this task's edits; no product code was changed by this task —
  only `scripts/e2e-agent-organization-product.mjs`,
  `scripts/e2e/agent-organization-ui.mjs`,
  `scripts/e2e/agent-organization-model.mjs`, and this document).
- Base: `origin/main`, as recorded by the runner's provenance capture
  (concrete base sha in the run's RESULT provenance).
- Suites: `scripts/e2e-agent-organization-product.mjs` full run, exit 1 —
  **18/19 PASS** in the final run: the 16 run17 scenarios all pass, plus the
  new S7-DEEP5-PRODUCT and S8-DOCK-CONTROL; S9-CONTINUE-RESTART-IMAGE FAILs
  on a real product defect (below), recorded honestly without weakening the
  assertion. `--check` PASS (14 script checks + 5 seams). Three full runs
  were made: run18a exposed two harness bugs of this task's own making (a
  `\s` escape lost in a template literal inside `readDockRows`, which turned
  the whitespace regex into an `s`-run regex, and a paste-acceptance check
  that mistook the panel handler's `preventDefault` for refusal) plus the
  S8 dock being collapsed when the row Stop was clicked; run18b passed S8
  fully and exposed the S7 history-echo nuance and the S9 wire defect;
  run18c is the recorded final state above. Harness fixes between runs
  changed only the test scripts, never product code or assertions about
  product behavior (the S7 isolation assertion now permits a coordinator's
  own issued Task call — visible in its flattened history — to echo its
  direct child's brief, while every other layer's brief sentinel, the root
  prompt, and the root-only token remain forbidden).
- New-scenario evidence (all assertions product-visible UI/wire):
  - S7-DEEP5-PRODUCT PASS: chain agents created via the Settings UI
    (org-link-a, org-link-b, org-leaf, org-leaf-sib; organization
    main -> nexus -> link-a -> link-b -> leaf, sibling also under link-b).
    The model fixture drives the chain from one parameterized layer table
    (persona + own brief marker), not per-layer branches. Wire evidence:
    all five pins used, no session-default model; each layer's requests
    carry only its own brief (plus the direct child's brief echoed by its
    own Task call); no layer sees the root prompt or the root-only token;
    the leaf is offered Read and its post-Read request contains the
    fixture file's content; the root final assistant text carries
    ORG-CHAIN-SYNTH-1/2/3 and ORG-CHAIN-LEAF-REPORT exactly once each.
    Dock evidence (generalized S1 reader, any depth): 4 rows in DOM order
    depths 0,1,2,3 titled by the four Task descriptions, row count equal
    to the four active delegations besides the root session.
  - S8-DOCK-CONTROL PASS, all three segments via real DOM controls:
    - steer-leaf: while the leaf's Read stream was held open by the
      fixture hold, the leaf transcript panel Composer (placeholder
      "Message the running subagent…", Send aria "Send to subagent")
      accepted typed text and a real CDP Send click; the leaf's next
      request carried the steer text together with the Read result, and
      all four ancestor pins made no new request at the steer moment.
    - stop-leaf: link-b fanned out to the held leaf and the sibling leaf;
      the leaf's dock-row Stop button (compact `button.stop-btn`, row
      kind `active`) was clicked with real CDP input while the hold was
      still open — no hold release needed for the stop to settle. The
      sibling completed, the root delivery carried the stop report
      (`ORG-CHAIN-STOPPED` synthesized from the aborted delegation
      result) and the sibling synthesis, the stopped leaf contributed no
      completion report, and the dock emptied after idle.
    - stop-branch: the running coordinator branch (org-link-a) was stopped
      from its dock row; the whole subtree execution disappeared, the
      root received the branch stop report, the dock emptied, and a fresh
      plain chain round in a new session completed afterwards (no
      orphans).
  - S9-CONTINUE-RESTART-IMAGE FAIL (real defect, segment stopped at the
    failing assertion): a plain chain round completed; after a real app
    restart the deep leaf's transcript tab reopened with its history
    visible (leaf report present). A 1x1 PNG pasted through a real DOM
    paste event staged in the panel composer strip, text was typed and
    Send clicked; the leaf's continuation request arrived with the text
    but **zero structured image parts**, and the leaf answered
    `ORG-CHAIN-IMAGE-DONE (no-image-part)` — the fixture's no-image branch,
    proving the wire shape at the record layer. Root cause, verified in
    source: Electron main prepares subagent images into both
    `attachments` (refs only, no bytes) and a separate `images` field
    carrying base64 (`prepareSubagentImages`, agent-ipc.ts), but the
    sidecar forwards only `params.attachments` for
    `agent.steerSubagent`/`agent.continueSubagent`
    (packages/agent-runtime/src/sidecar.ts `params.images` is never read),
    and the runtime's `parseChildInputImages`
    (delegation-user-input.ts) only accepts `attachments[].data` — which
    the renderer/main path never populates. The existing unit evidence
    (delegation-convergence.test.ts image-continue case) injects
    `data` directly at the runtime API, bypassing main+sidecar, so it
    stays green while the product path drops the image. The same drop
    affects panel steer-with-image (shared `parseChildInputImages`).
    This is a product defect for the owning batch; the scenario assertion
    was not weakened to pass.
- NOT RUN:
  - S9 draft-persistence sub-assertion: probed before/after a real restart
    on both composers (unsent marker text typed into the main composer and
    into the leaf panel). Both drafts were gone after restart — consistent
    semantics, not a defect: the main composer cache is renderer-memory
    only by contract ("Nothing here is written to disk; a full renderer
    reload still starts blank", composer-draft-cache.ts) and the subagent
    panel draft likewise resets per delegation/session
    (useSubagentComposerController identity-reset effect). Recorded NOT RUN
    in the scenario detail (`draftProbe`), never forced. Only a split
    (main preserved, panel lost) would be reported as a defect; that did
    not occur.
  - S9 ancestor-count and panel-visibility tail assertions after the
    image-part assertion: not reached because the scenario stops at the
    defect above, per the no-weakening rule.
  - None of the S8 segments: every probed control existed in the real DOM
    (dock-row Stop for leaf and coordinator branch; panel Composer steer),
    so no segment fell back to NOT RUN and no IPC call substituted a click.
- Environment: macOS arm64, Node v24.12.0; real built Electron + production
  Main + AgentSidecar + HostProcess + Rust/SQLite + Git in an isolated
  temporary HOME/profile/dataDir (kept for the failing S9 screenshot);
  only model mock is the loopback SSE fixture; no real provider, no user's
  running Desktop instance, no `verify:ui:*`, no commit or push.
- Remaining risk: the S9 image defect also covers steer-with-image through
  the same path (unproven by this run because S8a steered text-only); until
  the owning batch forwards `images` (or populates `attachments[].data`) at
  the sidecar/main boundary, panel image input to a running or settled
  subagent silently degrades to text-only. Everything else carries over
  from the run17 remaining-risk note, except that chains deeper than two
  edges are now product-E2E-proven by S7.

## E2E — S9 image continuation fix (2026-12-22, run19)

- Tested source: HEAD `8327c37fb` (`jorkey/integration`) plus the pre-existing
  uncommitted audit-fix working tree and this fix only:
  `packages/agent-runtime/src/sidecar-subagent-input.ts` (new boundary
  adapter), `packages/agent-runtime/src/sidecar.ts` (steer/continue wiring),
  `packages/agent-runtime/src/sidecar-subagent-input.test.ts` (new unit
  tests), and this document. No change to Electron main's emitted shape,
  to the runtime's `parseChildInputImages`, or to any S9 assertion.
- Base: `e98d83a05f7ed048a1d54611e169dca450b59579` (`origin/main`), as
  recorded by the runner's provenance capture.
- Suites: `pnpm build:js` PASS; `@pi-desktop/agent-runtime` typecheck PASS;
  targeted vitest PASS (new sidecar-subagent-input 6 tests, plus
  delegation-convergence and sidecar-prompt); `--check` PASS;
  `scripts/e2e-agent-organization-product.mjs` full run, exit 0 —
  **19/19 PASS**, including S9-CONTINUE-RESTART-IMAGE (run18: 18/19).
- Root cause (run18, confirmed in source before fixing): Electron main's
  `prepareSubagentImages` (agent-ipc.ts) emits two fields over one
  `prepared` array in the same order — `attachments` carrying durable refs
  only (no bytes) and a separate `images` field carrying base64 — while
  the sidecar forwarded only `params.attachments` for
  `agent.steerSubagent`/`agent.continueSubagent` (`params.images` was
  never read), and the runtime's `parseChildInputImages` only accepts
  `attachments[].data`. The existing runtime-level unit evidence injected
  `data` directly, bypassing main+sidecar, so it stayed green while the
  product path dropped the image.
- Fix (single boundary layer): the sidecar now normalizes the wire shape
  via `resolveSubagentInputAttachments` before either runtime call —
  ordinally corresponding `images` entries fill a missing
  `attachments[].data` (and a missing `mimeType`); an attachment already
  carrying `data` is never overwritten; with no `images` field (headless
  direct-call shape) attachments pass through unchanged. Runtime
  validation (image cap, mime checks in `parseChildInputImages`) is
  untouched and still downstream.
- S9 evidence this run: after a real restart, the deep leaf continued via
  panel paste+send; the leaf's continuation request carried
  `imagePartCount: 1` together with the image text (run18: zero image
  parts, fixture answered its no-image branch); the continuation result
  was visible in the transcript panel; ancestor request counts were
  unchanged across the continuation (org-model-main 3, org-model-nexus 4,
  org-model-link-a 4, org-model-link-b 4; leaf 2 -> 3). The tail
  assertions run18 never reached (ancestor-count invariance,
  panel-visible result) now pass unweakened.
- NOT RUN:
  - S9 draft-persistence sub-assertion: same consistent-semantics probe
    as run18 (both composers renderer-memory only across restart;
    recorded in the scenario detail `draftProbe`/`notRunSegments`,
    never forced). This remains the only NOT RUN segment.
  - No product-E2E segment steers a running leaf *with* an image (S8a
    steers text-only); steer-with-image shares the identical normalized
    path and is covered by the new boundary unit test (steer case), not
    by a dedicated product segment.
- Environment: macOS arm64, Node v24.12.0; real built Electron + production
  Main + AgentSidecar + HostProcess + Rust/SQLite + Git in an isolated
  temporary HOME/profile/dataDir; only model mock is the loopback SSE
  fixture; no real provider, no user's running Desktop instance, no
  `verify:ui:*`, no commit or push.

## Residual risks

- Root `fallbackModels` are launch-time only: the root definition's
  `[model, ...fallbackModels]` pins are chosen once at session launch;
  there is no mid-run fallback if the launched model later fails.
- A nested writable chain persisted before the upgrade, resumed after
  restart in an isolated session, is rejected `lineage_unverified`
  (fail-closed, no self-heal) because its pre-upgrade rows carry no
  verifiable worktree owner; root-owned legacy chains are unaffected.

## Final regression record (2026-12-22)

- Tested source: HEAD `1ce90cd8e` (`jorkey/integration`) plus the uncommitted
  unified-agent working tree (250 `git status` entries at validation start;
  the only later change is the EOF blank-line fix in
  `packages/agent-runtime/src/subagent-definitions.ts`, rechecked with
  `git diff --check` and its single-file test — behavior-neutral).
- Base: `1ce90cd8e`.
- Suites: single run 2026-12-22 16:46–16:54 Asia/Shanghai, no retry, no
  FORCE:
  - `pnpm build:js` PASS; desktop typecheck PASS; `pnpm lint` PASS.
  - Package tests all pass: shared 1568, agent-runtime 2147, host-runtime
    210, agent-host 66, i18n 28.
  - `cargo test -p host-core --locked agents` — 45 passed. (The full
    host-core suite was previously run on the same source: 1200 passed, the
    sole failure a deadline-sensitive flaky that passed on a single rerun;
    the full suite was not rerun in this round.)
  - E2E: nested-delegation 24/24; fullstack 33/33; subagents 82/82;
    agent-organization-product 11/11 (`force=false`).
  - Full desktop suite: 5451 tests, 5442 passed, 9 failed, 0 skipped. The
    9 failures match item-for-item the failure list previously confirmed
    on baseline `b41514e33`:
    - `apps/desktop/test/agent-runtime-bundle-package.test.mjs:81` —
      "split sidecar starts outside node_modules and loads native session
      chunks on demand" (split sidecar size assertion).
    - `apps/desktop/test/anthropic-oauth-retry.test.mjs:139` — "token
      requests identify the client instead of inheriting a browser
      User-Agent".
    - `apps/desktop/test/plugin-action-slots.test.mjs:95` — "a bar keeps
      exactly its host keys when no plugin adds to its slot".
    - `apps/desktop/test/plugin-action-slots.test.mjs:133` — "past three
      items a side folds the rest into a ⋯ menu at the bar's outer end".
    - `apps/desktop/test/plugin-action-slots.test.mjs:169` — "a reply's
      items act on the answer message the host keys act on".
    - `apps/desktop/test/session-transcript-empty-read.test.mjs:52` — "the
      empty read is retried once and then recovered instead of committed".
    - `apps/desktop/test/transcript-style.test.mjs:341` — "stopping a turn
      undoes an unanswered prompt or settles the partial reply".
    - `apps/desktop/test/transcript-style.test.mjs:605` — "conversation
      minimap hides until content overflows one viewport".
    - `apps/desktop/test/vendor-oauth-login.test.mjs:870` — "the pi-ai
      OAuth catalog supplies wire identities, not model limits".
- Result: unified-agent scope all pass this round; the 9 desktop failures
  are baseline failures, not introduced this round. Disclosure: in the
  alias-clearance round the product E2E first run flaked on S4/S6 and the
  same code reran 11/11; this closing round passed 11/11 in a single run.
- Environment: macOS arm64, Asia/Shanghai; E2E used an isolated temporary
  HOME plus the loopback SSE model fixture with real Host/SQLite/Git; no
  real provider and no user's running Desktop instance; no `verify:ui:*`
  was run.

## Industrial review and final regression record (2026-12-22)

- Tested source: `jorkey/integration` @ `8327c37fb` plus the uncommitted
  audit-fix working tree (at the narrow-rerun point: 77 files,
  +4724/-982; `git status` at that point also included newly added
  untracked documentation/test files).
- Base: `origin/main` `e98d83a05` (the product-E2E provenance base), and
  desktop baseline `b41514e33` with its 9 known failures (see the
  desktop row of the final table below).
- Environment: darwin-arm64, Node v24.12.0, cargo 1.94.1; real
  Electron/Host/SQLite/Git isolated instances plus a loopback model.
- Audit closure:
  - Phase 1: the 13 invariants hold. Aliases, the dead loader, and
    deprecated fields are cleaned up; `normalizeMode` storage folding
    and the deleted mode echo are recorded as they are, not dressed up
    as a compatibility layer.
  - Phase 2: 3 P1 + 5 P2 closed — root `maxTokens` now takes effect,
    catalog-failure degradation is unified, Rust scan diagnostics
    cover retired keys, IPC scope is unified, the resume enabled
    check is in place, and the prompt capability statement is fixed.
  - Phase 3: 2 P1 + 2 P2 closed — owner resolution is a single
    predicate backed by the persisted `sessionWorktree` fact, implicit
    consumption uses the unified predicate, lineage has no depth cap,
    and the creation window is rechecked. The F10 regression was
    eliminated by that low-entropy fix; from that point the fullstack
    suite ran 36/36 green from the start.
  - Review: three independent review passes confirmed the result is
    deliverable, with the accepted residuals below retained as known.
- Newly found during verification and fixed: the S9 product-E2E
  scenario exposed image attachments being lost across the process
  boundary; the fix is a single adapter at the sidecar boundary
  (recorded in the run19 section above), and product E2E now passes
  19/19.
- Final results:

| Check | Area | Result |
| --- | --- | --- |
| `pnpm build:js` | Build | PASS |
| Typecheck (desktop, shared, agent-runtime, host-runtime) | Typecheck | PASS |
| `pnpm lint` | Lint | PASS |
| Unit tests | shared | 1570 passed |
| Unit tests | agent-runtime | 2169 passed |
| Unit tests | host-runtime | 218 passed |
| Unit tests | i18n | 28 passed |
| Unit tests | plugin-sdk | 382 passed |
| Unit tests | plugin-devkit | 52 passed |
| Unit tests | voice-runtime | 51 passed |
| Unit tests | racp | 33 passed |
| Unit tests | agent-host | 66 passed |
| Unit tests | pi-host | 68 passed, 1 skipped |
| Unit tests | desktop | 5443 passed / 9 failed of 5452; the 9 failures are exactly the baseline `b41514e33` same-name failures |
| Unit tests | docs | 13/13 PASS |
| `cargo fmt --check` | Rust format | PASS |
| `cargo test -p host-core --locked` | host-core | 1204 passed, 6 ignored |
| `cargo clippy -p host-core --all-targets` | clippy | 1 pre-existing warning in `crates/host-core/src/sessions.rs` only |
| E2E nested delegation | E2E | 34/34 PASS |
| E2E fullstack | E2E | 54/54 PASS |
| E2E subagents | E2E | 82/82 PASS |
| E2E agent-organization product | E2E | 19/19 PASS |
| E2E send-now subagents | E2E | 2/2 PASS |
| `git diff --check` | Whitespace | PASS |

- Accepted residuals (known, not hidden):
  - Root `fallbackModels` are chosen only at launch; there is no
    mid-run fallback.
  - A runtime permission change applies only to new dispatches and
    resumes (the UI already hints this, and the spec states it).
  - A pre-upgrade persisted nested writable chain resumed after
    restart in an isolated session is rejected fail-closed (the safe
    direction); root-owned legacy chains are unaffected.
  - The single pre-existing clippy warning in
    `crates/host-core/src/sessions.rs`.
- NOT RUN:
  - `verify:ui:*` — not authorized, not run.
  - Real providers and the user's running Desktop instance — not run;
    every E2E above used a loopback fixture only.
- Out of scope by user decision: sections 8/9/10/12 were not done
  (performance soak, generative/mutation testing, real-model behavior
  evaluation, coverage planning).
