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
   persona prompt; optional frontmatter supplies `name` and `description`, and
   an absent `name` renders as the definition's id.
3. **Builtin `default` keeps the original PI-Desktop prompt.** The builtin
   canonical id is `default` and its actual name is `Default` (localized
   Default / 默认 / 預設), and its prompt mirrors the existing default
   runtime system prompt, so out-of-box behavior is unchanged.
4. **User definitions live in agent files, with project shadowing
   global.** Global files live at `~/.agents/agents/*.md`; project files
   live at `<project>/.agents/agents/*.md`. Precedence is
   project > global > builtin, resolved by id; user files shadow the
   builtin by id. Caps: at most 64 adopted definitions, 32 KiB per file.
   Symbolic links are never adopted; a file without a valid explicit `id` or
   a persona prompt is skipped silently and never fails the catalog or the
   session launch that reads it.
5. **Plan and Goal are completely removed as product concepts.** No modes,
   no `EnterPlanMode`/`EnterGoalMode`/`SubmitPlan`/`SubmitGoal` tools, no
   `plan_approvals` approval workflow, no contract artifacts, no mode
   selector in the Composer or Settings, no `defaultMode` /
   `mode` / `operatingMode` settings keys, and no Plan/Goal product entry
   points (commands, palette entries, shortcuts, locale strings).
6. **Migration is non-destructive.** Existing plan/goal/chat sessions and
   scheduled records resolve to the builtin primary Agent instance
   (`agent_id = 'default'`; `agent` is an ordinary user definition id and is
   never rewritten) with rows and transcript history preserved; no user
   artifact file is deleted. Legacy `plan_approvals` tables may remain inert
   in the schema for non-destructive upgrade. Concretely this is the schema
   v24 → v25 migration: `sessions.mode` becomes `agent_id`, app-settings
   `defaultMode` becomes `defaultAgentId`, and scheduled-task
   `mode` / `operatingMode` keys become `agentId` (agent ids are otherwise an
   open set owned by the catalog, so no value validation happens in the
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
   `plan` / `goal` / `chat` to the builtin `default` (a stored `agent` is an
   ordinary id and passes through unchanged); app-settings `defaultMode` maps
   to `defaultAgentId`; scheduled `mode` / `operatingMode` map to `agentId`.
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

## Amendment (2026-11-30, revised): document identity, optional display text, and scope addressing

*(Revised before release: the first version of this amendment derived identity
from the file name, generated an `agent-<hash>` handle for stems with no ASCII
slug, and kept a `primary-agent-aliases.json` compatibility registry. Those
mechanisms are removed; the persona-only model and scope addressing are
unchanged.)*

This amendment refines decisions 2 and 4. The facts below were implied rather
than stated, and the registry, launcher, picker, and Settings page depend on
them.

1. **Identity is the document's frontmatter `id`, and only that.** A user
   definition is adopted only when its Markdown document states a valid,
   explicit `id` and carries a persona prompt body. The `.md` file name is
   arbitrary and never supplies, changes, or qualifies identity, so no id is
   derived from the file name or the display name, and no hash handle, alias,
   secondary id, or app-local ownership record exists. A document whose id is
   missing, invalid, reserved, or repeated inside its own scope, or whose
   prompt is empty, is skipped silently: an external document is not
   application configuration, so scanning raises no error and offers no
   adoption prompt. Scanning is read-only and rewrites nothing.
2. **`plan`, `goal`, and `chat` stay reserved as ids**, because every
   stored-reference boundary folds them onto the builtin primary Agent
   (`default`); a document stating one is skipped, and an explicitly requested
   reserved id is refused with an inline error for that save. As display text
   those words are ordinary.
3. **`name` is optional display text, never identity.** The Markdown body is
   the whole persona prompt, and only `name` and `description` are header
   display fields. An absent `name` stays absent on disk and renders as the
   definition's id; no scan, load, suggestion, or save writes a name the user
   did not enter. Only those two header values and the body are rewritten on
   save, and every other frontmatter line — unknown keys, comments, ordering,
   quoting — is preserved exactly; a `name` or `description` stored as a block
   scalar is replaced together with its continuation lines. The values are
   written as plain scalars when the text round-trips and as a bounded
   double-quoted scalar (`\` and `"` escaped) otherwise, so quotes at a
   value's edges survive a save. This is a shallow header format, not a
   general YAML serializer.
4. **The document keeps its original path across edits.** A create writes
   `<id>.md` in the selected scope and may take a safe suffix on the physical
   file name when that path is occupied by an unrelated file, while the stored
   `id` keeps the exact requested value; ids are never auto-suffixed. An edit
   never renames a file the user did not ask to rename. Settings offers Edit
   and reveal for every user definition, GUI-created or hand-authored, and an
   externally written document becomes editable only when the user opens the
   sheet, edits, and saves it.
5. **Selection resolves by exact id, highest scope first.** Project
   definitions shadow global ones, and a user document overrides the builtin
   under the same id, so a user `default.md` supplies the builtin persona.
   Documents that repeat one id inside one scope are ambiguous: the whole
   group is excluded and the id resolves to the next scope or the builtin
   prompt. Changing an id on save changes identity without renaming the file or
   rewriting stored session, scheduled-task, and default references, so a
   stored old id falls back to the builtin persona. A save whose id duplicates
   another adopted document in the same scope is refused with an inline error,
   while the definition's own original file is excluded from that comparison.
6. **Scope is addressed explicitly.** Reads, writes, and deletes name the
   scope they mean and, for project scope, its project path. An explicit
   global request neither lists nor writes the open project's definitions; an
   update carries the stored record's own scope, so a project definition is
   never turned into a global file or the mirror case, and a same-id
   definition in the other scope is left untouched. The default-agent row is a
   global choice and lists builtin plus global definitions only.

Evidence: `crates/host-core/src/user_primary_agents.rs` and
`crates/host-core/src/user_primary_agents/{identity,scan,document}.rs`
with their registry tests, `packages/shared/src/primary-agents.ts`,
`apps/desktop/electron/main/runtime/primary-agent-launch.ts`,
`04-ux/06-settings-ia.md` (§ Agent / 智能体), E2E-PRIMARY-AGENT-EDIT,
E2E-PRIMARY-AGENT-DOCUMENT, E2E-PRIMARY-AGENT-SETTINGS, and
E2E-PRIMARY-AGENT-MENU.

## Amendment (2026-11-30): persona layering, and SYSTEM.md retirement

This amendment states the prompt layering the persona-only model implies. One
persona, one resolution, one additive user layer:

1. **The primary Agent is the only persona layer.** A launch composes the
   selected definition's prompt at the head of the system prompt. The builtin
   product prompt fills that same slot explicitly when the catalog has no
   definition for the requested id — including the builtin id itself, which a
   user definition may shadow — and never surfaces as an omission the runtime
   reinterprets. `packages/shared/src/primary-agents.ts` owns the single
   resolution function (`resolvePrimaryAgentFromCatalog`), so Desktop, the
   headless Host, and the native imported-pi adapter resolve identity and
   fallback the same way; a read failure or a deleted id yields the original
   builtin prompt, not a blank one.
2. **`SYSTEM.md` is retired across ADE.** Desktop session launches, headless
   launches, and native imported pi sessions no longer discover, read, replace,
   or fall back to `SYSTEM.md`. There is no compatibility switch and no
   residual native exemption: the native adapter receives the resolved persona
   and the additive text explicitly, so the upstream pi loader performs no
   discovery of its own. A file left on disk by an earlier build is inert.
3. **Platform operational rules always stay.** The persona slot owns the
   voice only. Collaboration, search, the edit contract, shell guidance,
   scratch mechanics, delegation steering, and skill instructions are composed
   by the runtime after the persona and are not removable by a definition or a
   context file.
4. **`APPEND_SYSTEM.md` is additive and a separate layer.** It is discovered
   once per launch at `<workspace>/.pi/APPEND_SYSTEM.md` (project, wins) and
   `~/.pi/agent/APPEND_SYSTEM.md` (global), capped at 64 KiB, absent when
   whitespace-only, and placed before the project instruction chain so the
   user's own `AGENTS.md` keeps the last word. A change retires the runtime
   through the reuse match; the file is not re-read per tool call.
5. **The workspace instruction chain is unchanged.** `AGENTS.md`, project
   instructions, and project memory keep their existing positions and
   precedence; this amendment removes a persona source, not a workspace rule
   source.

Compatibility: a user who configured behavior only through `SYSTEM.md` must
copy or import that text into a named primary Agent definition (Settings →
Agent → Primary Agent, `~/.agents/agents/*.md`), where the persona is editable,
stored, and visible. The app deletes or rewrites no user file, performs no
automatic migration or clear, and does not imply the original file stays
independently active: it simply has no effect.

Evidence: `packages/shared/src/primary-agents.ts`,
`packages/agent-runtime/src/append-system-prompt.ts` and the composition order
in `packages/agent-runtime/src/runtime.ts` (`composeSystemPrompt`),
`apps/desktop/electron/main/runtime/{primary-agent-launch,session-launch}.ts`,
the native branch of `apps/desktop/electron/main/ipc/agent-ipc.ts`,
`apps/desktop/test/{primary-agent-launch,custom-system-prompt-launch,native-pi-agent-prompt}.test.mjs`,
and `03-runtime/02-agent-runtime.md` §7.
