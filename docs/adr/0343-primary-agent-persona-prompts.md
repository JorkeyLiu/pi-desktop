# ADR 0343: Primary Agent is a user-owned Markdown persona prompt

- **Status**: Accepted
- **Date**: 2026-11-28
- **Deciders**: PI-Desktop maintainers
- **Related**: [ADR 0052](0052-plan-operating-state-and-approval-boundary.md) ·
   [ADR 0053](0053-plan-checkpoint-artifact-and-execution-epoch.md) ·
   [D188 / D189 / D198](../spec/08-meta/decisions-log.md) ·
  [02-agent-runtime §5b](../spec/03-runtime/02-agent-runtime.md) ·
  [04-ux/06-settings-ia](../spec/04-ux/06-settings-ia.md) ·
  [E2E-PRIMARY-AGENT user path](../spec/06-delivery/04-e2e-test-plan.md)

## Context

PI-Desktop shipped one pi Agent with three operating modes — Agent, Plan,
and Goal. Plan and Goal were contract states of the same Agent with a
separate approval pipeline: `EnterPlanMode` / `EnterGoalMode` and
`SubmitPlan` / `SubmitGoal` tools, a host-owned `plan_approvals` table with
a `kind` discriminator, immutable `.pi/plan/*.md` / `.pi/goal/*.md`
artifacts, an approval bar with an explicit permission-mode selection, a
mode-specific tool allowlist (Read/Glob/Grep/BrowserPreview/Bash plus the
submit tool; Write/Edit/plugin denied), and a startup fence that
interrupted pending/queued/running contract work without replay
(D188 / D189 / D198, ADRs 0052–0054, E2E-104 through E2E-111a).

That machinery carried a permanent cost: a second tool-harness policy, a
second prompt family (§7.2/§7.2a), a second approval surface and vocabulary
(including the remote-control approval row), mode-specific E2E lanes, and a
Composer mode chip that gated sends on pending contract state. The product
question it answered — "review this checkpoint before execution" and "reach
this outcome autonomously" — is answered more simply by the Agent itself:
a user-authored persona prompt that tells the same open harness how to
behave, with model choice, permission mode, and termination left in the
composer runtime controls the user already operates per turn.

## Decision

1. **One open common harness for every primary Agent.** The ADE supplies a
   single execution surface — the same tools, MCP tools, permission
   mechanism, model selection, and normal termination/cancellation — for
   every primary Agent. There are no mode-specific harnesses, tool
   allowlists, approval workflows, or entry points anymore.
2. **A primary Agent is only a user-owned Markdown persona prompt.**
   Definitions carry exactly five fields — `id`, `name`, `description`,
   `prompt`, `scope` — and nothing else. No per-definition tools, model,
   permission, or thinking configuration. The Markdown body is the complete
   persona prompt; optional frontmatter supplies `name` and `description`
   (filename fallback for the name).
3. **Builtin `agent` keeps the original PI-Desktop prompt.** The builtin
   default id is `agent` and its prompt mirrors the existing default
   runtime system prompt, so out-of-box behavior is unchanged.
4. **User definitions live in agent files, with project shadowing
   global.** Global files live at `~/.agents/agents/*.md`; project files
   live at `<project>/.agents/agents/*.md`. Precedence is
   project > global > builtin, resolved by id; user files shadow the
   builtin by id. Caps: at most 64 adopted definitions, 32 KiB per file.
   Symbolic links are never adopted; files without a usable persona prompt
   produce per-file diagnostics and do not fail the catalog or the session
   launch that reads it.
5. **Plan and Goal are completely removed as product concepts.** No modes,
   no `EnterPlanMode`/`EnterGoalMode`/`SubmitPlan`/`SubmitGoal` tools, no
   `plan_approvals` approval workflow, no contract artifacts, no mode
   selector in the Composer or Settings, no `defaultMode` /
   `mode` / `operatingMode` settings keys, and no Plan/Goal product entry
   points (commands, palette entries, shortcuts, locale strings).
6. **Migration is non-destructive.** Existing plan/goal/chat sessions and
   scheduled records resolve to the ordinary agent (`agent_id = 'agent'`)
   with rows and transcript history preserved; no user artifact file is
   deleted. Legacy `plan_approvals` tables may remain inert in the schema
   for non-destructive upgrade. Concretely this is the schema v24 → v25
   migration: `sessions.mode` becomes `agent_id`, app-settings
   `defaultMode` becomes `defaultAgentId`, and scheduled-task
   `mode` / `operatingMode` keys become `agentId` (agent ids are otherwise
   an open set owned by the catalog, so no value validation happens in the
   migration).
7. **Settings IA: one top-level 智能体 / Agent entry.** Settings keeps a
   single `Agent` / 智能体 main-menu entry holding two peer views —
   主代理 / Primary Agent and 子代理 / Subagent — switched in-page
   (segmented/tab switch), not a further navigation level. The primary-Agent
   catalog (view/select/create/edit/remove, scope display, diagnostics) lives
   on the 主代理 view; the subagent tool/model/scope configuration stays
   independent on the 子代理 view. Model choice and execution permission stay
   in the composer runtime controls, not in Agent definitions or settings.

## Alternatives considered

- **Keep Plan/Goal as harness modes with narrower scope.** Rejected: the
  cost was the parallel harness itself (policy, prompts, approvals,
  surfaces, E2E lanes), not its width. Narrowing it would keep every
  parallel path while serving fewer users.
- **Per-Agent tool/model/permission configuration.** Rejected: it
  reintroduces mode-specific harnesses under a new name and splits the one
  permission story the composer controls already tell. Persona-only
  definitions keep the harness common by construction.
- **Migrate legacy contract rows into new approval artifacts.** Rejected:
  there is no approval pipeline left to migrate into. Historical
  submissions stay readable as transcript history; only the live
  discriminator changes meaning.
- **Delete legacy tables and artifact files on upgrade.** Rejected:
  destructive upgrade risks user data for no runtime benefit. Inert tables
  and untouched user files are the safe default.

## Consequences

- The Composer loses its mode chip and becomes a primary-Agent picker plus
  the existing model/reasoning/permission runtime controls; pending
  contract state no longer gates sends.
- Settings loses the default operating mode (Agent / Plan / Goal); the single
  智能体 / Agent entry gains the 主代理 / Primary Agent peer view, while the
  子代理 / Subagent view keeps its tool/model/scope configuration unchanged.
- The runtime, IPC/host-RPC, protocol, tools/permissions, security, and
  plugin specs lose every mode-specific clause; the shared harness,
  permission, and termination semantics are the only ones left to
  describe.
- E2E-104 through E2E-111a, E2E-PLAN-005, E2E-PLAN-WORKSPACE,
  E2E-PLAN-HISTORY, E2E-1174, and the Plan/Goal halves of E2E-088 / E2E-117
  are superseded by the E2E-PRIMARY-AGENT user path (select, edit, scope
  precedence, fallback to builtin, legacy migration).
- Historical decisions (D188, D189, D198, and the Plan/Goal amendments)
  are preserved as history with supersession notes; they are not rewritten.

## Migration

1. Schema v24 → v25 renames `sessions.mode` to `agent_id` and normalizes
   `plan` / `goal` / `chat` to `agent`; app-settings `defaultMode` maps to
   `defaultAgentId`; scheduled `mode` / `operatingMode` map to `agentId`.
2. `packages/shared/src/primary-agents.ts` owns the catalog contract
   (parse, merge, precedence, diagnostics); `crates/host-core` owns the
   file scan (`user_primary_agents.rs`) and the DB migration
   (`db/primary_agent_migration.rs`).
3. Specs updated in the same change: `00-baseline.md`,
   `01-product/00-overview.md`, `01-product/01-product-scope.md`,
   `02-architecture/01-architecture.md`,
   `02-architecture/05-remote-agent-control.md`,
   `03-runtime/01-ipc-protocol.md`, `03-runtime/02-agent-runtime.md`
   (§5b/§5e.1/§7.2/§7.2a), `03-runtime/03-tools-and-permissions.md`
   (one open harness; no Plan/Goal mode clauses),
   `03-runtime/04-data-storage.md` (mode semantics historical; v25
   migration noted), `03-runtime/05-host-core-rust.md`,
   `03-runtime/06-host-rpc-protocol.md`,
   `03-runtime/07-process-model.md`, `03-runtime/08-error-codes.md`,
   `03-runtime/10-session-state-machine.md` (bannered historical),
   `04-ux/01-ui-ia.md`, `04-ux/02-i18n-english-first.md`,
   `04-ux/03-permission-ux.md`, `04-ux/04-builtin-commands.md`,
   `04-ux/06-settings-ia.md`, `04-ux/07-ui-design-system.md`,
   `04-ux/08-component-spec.md`, `04-ux/09-interaction-patterns.md`,
   `05-security/01-security.md`,
   `05-security/02-remote-control-security.md`,
   `06-delivery/01-mvp-milestones.md`,
   `06-delivery/02-acceptance-criteria.md`,
   `06-delivery/04-e2e-test-plan.md` (superseded lanes + new user path),
   `07-plugins/09-plugin-command-palette.md`,
   `07-plugins/12-plugin-ipc-and-host-services.md`, `spec/README.md`,
   and the decisions log (D670).
