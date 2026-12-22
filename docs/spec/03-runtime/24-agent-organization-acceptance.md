# Acceptance checklist — unified agent definitions and organization (ADR 0354)

Status: **record only.** This document records the baseline, what has been
verified in stage 1 (shared contracts), the stage 2–4 work, and the dedicated
product E2E run recorded in the E2E section below (run16, 2026-12-22). It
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
  directly; see the S3 assertion semantics in the E2E section). Chains deeper
  than two edges and the concurrency cap are runtime-integration/unit
  evidence (`nested-delegation.test.ts`, stage 1 evidence above) — not
  product-E2E-proven.)
- [x] Model precedence: main-session explicit choice > launched agent default;
  a delegation call's own pin > session fallback.
  (Evidence: product E2E run16 — S6-MODEL-OVERRIDE: explicit root model
  override leaves agent pins intact and records the source.)
- [x] Permission = effective environment/session value only; no per-definition
  permission field.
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
  `resolveAgentProviders` directly, the former alias test asserts the
  canonical `loadAgentCatalog` shape, and
  `git grep -n -E 'resolveSubagentProviders|loadSubagentDefinitions|subagentDefinitionDir|UserSubagentDocument|LoadSubagentOptions' -- ':!docs'`
  returns zero hits.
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
