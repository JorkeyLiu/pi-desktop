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

## Amendment (2026-11-30): identity, display header, and scope addressing

This amendment refines decisions 2 and 4. The persona-only model is unchanged;
the facts below were implied rather than stated, and the registry,
launcher, picker, and Settings page all depend on them.

1. **Identity comes from the file name, never from the display name.** A
   definition's `id` is derived from the Markdown file stem it lives in
   (`<scope-dir>/<id>.md`) when the file is adopted, and an edit never renames
   it. Frontmatter `name` and `description` are display text only: a Chinese,
   translated, shortened, or empty display name keeps the same file and id,
   and the file name is the display-name fallback when frontmatter `name` is
   missing or empty. A stem with no usable ASCII slug — Chinese and other
   Unicode names, punctuation-only names — gets a stable `agent-<hash>`
   handle derived from that stem instead of being dropped or transliterated.
   An id supplied on create is honored or rejected, never rewritten, and a
   value the grammar cannot express cannot escape the scope directory.
   `plan`, `goal`, and `chat` stay reserved as identities because every
   stored-reference boundary folds them onto the builtin `agent`; `agent`
   itself is available, and a user file with that id overrides the builtin
   persona — session launch reads the catalog for that id like any other.
   Those three words are ordinary *display* text, though: a definition named
   `Plan` is stored under a generated handle, a file stem that would only slug
   to a reserved word is adopted the same way and reported as a diagnostic,
   and an explicitly requested reserved id is refused instead. The display
   name stays editable, and changing it never changes identity; the write
   API refuses a payload that names an id other than the stored canonical id
   or one of its aliases instead of performing a rename.
2. **Only `name` and `description` are the document header.** The Markdown
   body is the whole persona prompt. An edit rewrites those two header values
   and the body, and leaves every other frontmatter line — unknown keys,
   comments, ordering, quoting — exactly as the user wrote it; a `name` or
   `description` stored as a block scalar is replaced together with its
   continuation lines so none are orphaned.
   The two header values are written as plain scalars when that text already
   round-trips, and as a double-quoted scalar with `\` and `"` escaped when it
   does not; the reader decodes a balanced quoted scalar exactly and otherwise
   keeps the value the shared parser produced, so quotes at the edges of a
   name or description survive a save. This is the document's own shallow
   header format, not a general YAML serializer: only these two fields are
   emitted, a bare block scalar indicator is rejected as a value, and no
   nested map, sequence, or anchor is produced.
3. **Scope is addressed explicitly.** Reads, writes, and deletes name the
   scope they mean and, for project scope, its project path. An explicit
   global request neither lists nor writes the open project's definitions;
   an update carries the stored record's own scope, so a project definition is
   never turned into a global file or the mirror case, and a same-id
   definition in the other scope is left untouched. The default-agent row is a
   global choice and lists builtin plus global definitions only.

Legacy references stay addressable through two routes. A definition answers
to the id an earlier build would have derived from its current frontmatter
display name, so a stored session, scheduled task, or saved default that
still carries that id keeps its persona. A display name is editable, and
after the user renames it in Settings no scan can reconstruct the old id, so
the registry also keeps one app-local compatibility file,
`<data-dir>/agent-capabilities/primary-agent-aliases.json`. That file records
which definition owns an address when this build creates one, and the
unambiguous aliases that resolved to a definition at the moment it was written.
That file is capped (256 entries, four remembered references per definition
plus an ownership marker), written when a definition is created or edited,
dropped when it is deleted, and bound to a digest of the exact document it
was recorded against. It is host-internal metadata with no user-visible
header field and is not a configuration surface: an absent or unreadable file
costs aliases, never a persona. A canonical id outranks any alias in every
scope; an alias whose digest no longer matches the file on disk, because the
file was rewritten outside the app, stops applying instead of pointing at a
different persona; and an address two definitions claim resolves to nothing
rather than to whichever file was scanned first. A stored reference therefore
falls back to the builtin persona instead of silently switching to another
prompt.

Evidence: `crates/host-core/src/user_primary_agents.rs` and
`crates/host-core/src/user_primary_agents/{identity,scan,aliases,document}.rs`
with their registry tests, `packages/shared/src/primary-agents.ts`,
`apps/desktop/electron/main/runtime/primary-agent-launch.ts`,
`04-ux/06-settings-ia.md`, `04-ux/08-component-spec.md` (§11),
E2E-PRIMARY-AGENT-SETTINGS, and E2E-PRIMARY-AGENT-MENU.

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
