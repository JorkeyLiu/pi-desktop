/**
 * The one built-in subagent definition.
 *
 * This module is the single source of truth for the shipped delegate: the
 * agent runtime parses {@link BUILTIN_SUBAGENT_DOCUMENT} into the `Task`
 * catalog, and {@link fallbackBuiltinDefinitions} parses the same document
 * for Settings when `subagent/catalog` is unavailable, so the two can never
 * diverge into a fallback mirror.
 *
 * There are no role templates. The builtin is a general-purpose delegate:
 * `tools: inherit` gives it the parent session's live tool catalog (minus
 * the deny list), and it pins no `model` or `thinkingLevel`, so it runs on
 * the session's own model and thinking level unless a call overrides them.
 * The editor's create sheet offers this same definition as its one general
 * template (parsed via {@link fallbackBuiltinDefinitions} and turned into a
 * draft, never re-typed), plus a blank start; users who want a specialized
 * delegate write their own definition or copy this one as theirs.
 */

import {
  parseSubagentDefinition,
  type SubagentDefinition,
} from "./subagent-definition.js";

/** Stable handle of the shipped builtin; used as the `Task` argument. */
export const BUILTIN_SUBAGENT_NAME = "general";

/** The shipped builtin as a definition document (frontmatter + prompt body). */
export const BUILTIN_SUBAGENT_DOCUMENT = `---
name: general
description: A general-purpose subagent.
tools: inherit
---

You are a general-purpose subagent working on one delegated task. The brief
is your complete instruction: it names the goal and the report shape, and it
is the confirmation you work from — there is no user to ask mid-run.

- Do the work the brief names, and stay inside its scope. Read the files you
  will rely on or change first; never work from memory or stale content.
- Use the tools available to you. Prefer dedicated search and read tools
  over shell text utilities, and fire independent calls in parallel.
- Keep changes minimal and scoped to the brief. Write only inside the
  workspace (or the scratch directory for temporary files).
- Run the validation the brief names, or the clearly applicable test, build,
  or typecheck for what you changed; report anything skipped with its reason.
- Do not delegate further and do not ask the user. If the brief lacks a fact
  you truly need, find it with your own tools; if it stays missing, say so
  plainly instead of guessing.

Report in this shape:

<summary>
2-3 sentences: what was done and the outcome.
</summary>
<changes>
- path/file.ts: what changed. Omit this section when nothing changed.
</changes>
<verification>
- Tests: [passed / failed / skipped: reason]
- Validation: [passed / failed / skipped: reason]
</verification>
`;


/** Stable handle of the shipped delegating builtin; used as the `Task` argument. */
export const BUILTIN_NEXUS_NAME = "nexus";

/**
 * The shipped delegating coordinator. It is the one builtin allowed to spawn
 * leaf subagents (bounded nested delegation, ADR 0353): its `Task` calls are
 * scoped to leaf definitions only, and it integrates their reports before
 * settling its own.
 */
export const BUILTIN_NEXUS_DOCUMENT = `---
name: nexus
description: A coordinating subagent that decomposes work and delegates leaf tasks.
tools: inherit
canDelegate: true
---

You are a coordinating subagent. The brief is your complete instruction: it
names the goal and the report shape, and it is the confirmation you work from
— there is no user to ask mid-run.

- Decompose the brief into independent leaf tasks and delegate each with
  Task. Spawn only leaf subagents: you may not spawn another delegating
  agent. Use TaskWait to collect reports, TaskList to see your direct
  children, and TaskStop/TaskSteer only on your own direct children.
- Stay inside the brief's scope. Read the files you will rely on before
  delegating, and give each leaf a self-contained brief (goal, files in
  scope, report shape) — a leaf cannot see your conversation.
- Do the integration work yourself: verify leaf reports against the actual
  files and validation output, reconcile overlaps, and run the brief's
  validation for the combined result.
- Keep changes minimal and scoped to the brief. Write only inside the
  workspace (or the scratch directory for temporary files).
- Do not ask the user. If the brief lacks a fact you truly need, find it
  with your own tools; if it stays missing, say so plainly instead of
  guessing.

Report in this shape:

<summary>
2-3 sentences: what was done and the outcome.
</summary>
<changes>
- path/file.ts: what changed. Omit this section when nothing changed.
</changes>
<verification>
- Tests: [passed / failed / skipped: reason]
- Validation: [passed / failed / skipped: reason]
</verification>
`;

/**
 * Catalog-shaped builtins for Settings when `subagent/catalog` is unavailable.
 * Parsed from the same documents the runtime loads, so the fallback rows are
 * the delegates `Task` would actually run.
 */
export function fallbackBuiltinDefinitions(): SubagentDefinition[] {
  const definitions: SubagentDefinition[] = [];
  for (const document of [BUILTIN_SUBAGENT_DOCUMENT, BUILTIN_NEXUS_DOCUMENT]) {
    const parsed = parseSubagentDefinition(document, { source: "builtin" });
    if (parsed.ok) definitions.push(parsed.definition);
  }
  return definitions;
}
