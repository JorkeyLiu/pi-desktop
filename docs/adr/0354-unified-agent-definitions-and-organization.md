# ADR 0354: Unified agent definitions and a separate organization

- Status: Accepted
- Deciders: PI-Desktop core (user-approved architecture)
- Related: ADR 0062 (bounded subagents), ADR 0089 (background delegation),
  ADR 0246 (tools inherit), ADR 0353 (bounded nested delegation, superseded
  in its definition/depth semantics by this ADR),
  `packages/shared/src/agent-definition.ts`,
  acceptance criteria: `../spec/03-runtime/24-agent-organization-acceptance.md`

## Context

PI-Desktop carried two agent-definition families with divergent identity
rules, storage, and capability semantics: prompt-only primary agents
(`id`, max 64, global+project, no tools/model) and subagents (`name` as
identity, max 40, global-only, tools/model/permission/`canDelegate`/
`inheritTools`). Which family an agent belonged to decided whether the
user could start it directly, whether it could delegate, and how deep
delegation could go — the definition had to encode its position in the
system instead of what the agent is.

Three facts from the approved design replace that split:

1. An agent definition describes only the agent itself: identity,
   persona, ordinary tools, and stored model preferences.
2. Who may delegate to whom is a separate user-owned organization, not a
   property of a definition.
3. Security permission is a property of the ADE environment (the
   effective session value), not of any agent. Delegation depth is not a
   configurable limit; it follows from traversing a finite, acyclic
   organization.

## Decision

### One definition

- A single `AgentDefinition` (`packages/shared/src/agent-definition.ts`)
  serves every agent: `{ id, name, description, prompt, tools, model?,
  fallbackModels?, thinkingLevel?, maxTokens?, idleTimeoutSeconds?,
  maxDurationSeconds?, scope, source?, projectPath?, enabled?,
  enabledSource?, globalEnabled?, diagnostics? }`.
- `id` is the stable machine identity using the primary grammar
  (lowercase ASCII letters/digits/hyphens, max 64 chars; `plan`/`goal`/
  `chat` reserved because stored references fold them to `default`).
  `name` is display text only, never an address. Identity is declared,
  never derived from a file name or display name.
- `tools` is an ordinary-tool selection only: `"*"` (every applicable
  ordinary tool the current environment offers), an explicit name list,
  or `[]` (deliberately no ordinary tools — a pure coordinator or
  reasoner is a legal definition). `*` and explicit lists never include
  delegation tools or position-exclusive tools
  (`AGENT_NON_ORDINARY_TOOLS`); those come from organization and runtime
  position.
- `model` is always the object pin `{ providerId, modelId }` (never the
  legacy `"<provider>/<model>"` settings string). `model`,
  `fallbackModels`, `thinkingLevel`, and `maxTokens` are stored
  preferences. `idleTimeoutSeconds`/`maxDurationSeconds` are retained
  only as transitional runtime-policy fields that current seams still
  consume; they are not identity and gain no new surface.
- There is no `canDelegate`, `inheritTools`, `permission`,
  `availability`, `parent`, delegate whitelist, or depth parameter on a
  definition. The parser diagnoses retired keys with warnings and never
  honors them.

### Organization, stored separately

- `AgentOrganization { parents: Record<childId, parentId> }` is a strict
  single-parent forest stored independently of definitions (global
  `~/.agents/organization.json`); roots are absent keys. Definitions are
  discovered along the existing primary seam: `~/.agents/agents` and
  `<project>/.agents/agents`, with `scope`/`projectPath`/`source` and
  per-project `enabled` provenance exactly as primary agents resolved.
- Dangling references are legal state: a child or parent may be absent
  or disabled in the current project. Registration validation
  (`validateAgentOrganization`) covers every mapped id, present or not,
  and rejects only invalid ids, self-parentage, and cycles.
- Delegation candidacy is computed against the current project's enabled
  set relative to the caller (`agentOrganizationDescendants` /
  `canAgentDelegateTo`): strict descendants only, and traversal never
  penetrates a missing or disabled intermediate node. The user may start
  any enabled agent directly, including a node whose ancestors are
  absent — reachability constrains delegation, not ownership.
- `Task` (and its lifecycle siblings) is derived, not selected: an
  executing agent receives delegation tools when it has reachable
  descendants. Because every delegation step moves strictly downward in
  a finite acyclic forest, a single execution path terminates without a
  numeric depth cap.

### Builtins

- Only the existing builtins ship: `default` and `general`.
- The shipped organization is `BUILTIN_AGENT_ORGANIZATION`
  (`general` → `default`), preserving ordinary root-to-general
  delegation. An explicitly saved empty organization is truly empty; no
  relationship is resurrected beyond the absence of a saved file.

### Model and permission precedence

- Root launch follows the primary seam (`resolveAgentLaunch`): legacy
  ids fold to `default`, only `id` matches, disabled/missing falls back
  to the builtin `default` with a non-blank prompt.
- A main session's explicit model choice outranks the launched agent's
  stored preference; that explicit choice applies to the agent the user
  is operating, not to every delegate. A delegated agent uses its own
  pinned preference when the spawning call does not pin one.
- The origin of a root session's stored selection is persisted beside
  `providerId`/`modelId` as `modelSelectionSource`
  (`"user" | "agent" | "default"`, nullable): only an explicit Composer
  choice writes `"user"`; absent, `null`, or an unknown value is automatic
  resolution and never counts as `"user"`. The same-named field rides in a
  steer request's `modelSelection` object. Shared type:
  `ModelSelectionSource` (`packages/shared/src/types/models.ts`).
- Permissions resolve only from the environment's effective session
  value for every executing agent in the tree. Skipping an intermediate
  organization node cannot bypass or add a permission layer, because
  definitions carry none.

### System prompts

- Runtime system-prompt assembly states execution facts (current agent,
  direct owner or user entry, reachable delegates, effective tools) and
  must not prescribe the user's way of working; work style belongs to
  the agent persona the user wrote. Standing rules that assumed the old
  families (no recursive delegation, leaf-only children, "delegated by
  the main agent") are consequences to remove with the migration, not
  part of this decision's contract shape.

### Host surface

- One RPC family replaces both legacy families:
  `agents.catalog/list/read/create/update/remove/setEnabled/
  resetEnabled/transfer` plus `agents.organization.get/set`, with the
  typed params/results in `agent-definition.ts` mirroring the primary
  shapes (`{ agents }`, `{ agents, diagnostics }` via catalog,
  `{ agent, body }`, `{ agent }`, `{ ok }`).
- One IPC family mirrors it (`pi-desktop/agent/*`) with one change event
  (`pi-desktop/agent/event/changed`, payload
  `AgentDefinitionChangeEvent { kind: "definition" | "organization" }`).

## Consequences

- Definition configuration has no compatibility transition: there are no
  released users of the transitional format, so old definition files are
  not migrated or aliased. User data and conversation/execution history
  are retained unchanged; stored agent references resolve through the
  existing `normalizeAgentId` folding.
- The old exports/channels (`primaryAgents.*`, `agents.*` subagent RPC
  over `subagent/*` IPC, `PrimaryAgentDefinition`, `SubagentDefinition`,
  `UserSubagentRecord/Input`, `parseSubagentDefinition`,
  `resolveSubagentToolNames`, `subagent-presets`, capability enable
  stores for the two families) have been removed as Rust, runtime, and
  UI consumers moved to the unified surface: the shared
  `primary-agents.ts`, `subagent-definition.ts`, and
  `subagent-presets.ts` modules and host-core's `user_subagents.rs` no
  longer exist, and no permanent dual surface remains. The former
  `@deprecated` runtime loader aliases in
  `packages/agent-runtime/src/subagent-definitions.ts`
  (`loadSubagentDefinitions`, `UserSubagentDocument`,
  `LoadSubagentOptions`, `subagentDefinitionDir`,
  `resolveSubagentProviders`) have been removed: production callers use
  `loadAgentCatalog` and `resolveAgentProviders` directly.
- Single-parent organization is a deliberate trade: two different
  coordinators cannot share one specialist definition as a subordinate.
  The reuse path is multiple executions of one coordinator definition,
  not multiple parents. A future multi-parent DAG would be a new ADR.
- Organization changes take effect for new delegations; an executing
  agent's already-established ownership, reporting line, and workspace
  lineage are execution facts and do not drift when the organization
  file changes.
- Empty-tools and deep-chain definitions are now legal shapes the
  runtime must handle honestly (a zero-ordinary-tool coordinator still
  delegates; a long chain is bounded by the forest, not a cap). Resource
  limits (concurrency, cancellation) remain runtime responsibilities
  and must not silently reintroduce a hidden depth limit.
