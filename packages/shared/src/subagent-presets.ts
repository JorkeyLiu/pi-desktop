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

/**
 * Catalog-shaped builtin for Settings when `subagent/catalog` is unavailable.
 * Parsed from the same document the runtime loads, so the fallback row is
 * the delegate `Task` would actually run.
 */
export function fallbackBuiltinDefinitions(): SubagentDefinition[] {
  const parsed = parseSubagentDefinition(BUILTIN_SUBAGENT_DOCUMENT, {
    source: "builtin",
  });
  return parsed.ok ? [parsed.definition] : [];
}
