/**
 * Tests for the single built-in subagent definition in `subagent-presets`.
 *
 * The module is the one source of truth for the shipped delegate: the
 * agent runtime parses `BUILTIN_SUBAGENT_DOCUMENT` into the `Task` catalog
 * and `fallbackBuiltinDefinitions` parses the same document for Settings,
 * so these tests pin the shape both sides inherit. There are no role
 * templates: the builtin is general-purpose, declares `tools: inherit`,
 * and pins neither a model nor a thinking level.
 */

import { describe, expect, it } from "vitest";
import {
  BUILTIN_SUBAGENT_DOCUMENT,
  BUILTIN_NEXUS_NAME,
  BUILTIN_SUBAGENT_NAME,
  fallbackBuiltinDefinitions,
} from "./subagent-presets.js";
import { parseSubagentDefinition } from "./subagent-definition.js";

describe("BUILTIN_SUBAGENT_DOCUMENT", () => {
  it("is the one general-purpose builtin", () => {
    expect(BUILTIN_SUBAGENT_NAME).toBe("general");
    const parsed = parseSubagentDefinition(BUILTIN_SUBAGENT_DOCUMENT, {
      source: "builtin",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.name).toBe(BUILTIN_SUBAGENT_NAME);
    expect(parsed.definition.source).toBe("builtin");
    // Exact neutral identity summary, carried verbatim by the editor's
    // general template and the runtime Task catalog line. It states what
    // the delegate is; it must not pitch when to delegate.
    expect(parsed.definition.description).toBe("A general-purpose subagent.");
    // Identity only: no dispatch pitch, no tool/model/thinking inheritance
    // claim (inheritance lives in `tools: inherit` and the empty pins).
    expect(parsed.definition.description).not.toContain("Use for");
    expect(parsed.definition.description).not.toContain("inherits");
    expect(parsed.definition.prompt).toContain(
      "You are a general-purpose subagent",
    );
    expect(parsed.definition.prompt.length).toBeGreaterThan(50);
  });

  it("inherits the parent session's tools via `tools: inherit`", () => {
    const parsed = parseSubagentDefinition(BUILTIN_SUBAGENT_DOCUMENT, {
      source: "builtin",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.inheritTools).toBe(true);
    // `inherit` alone declares no assignable extras at parse time; the
    // runtime unions in the parent's live catalog at spawn.
    expect(parsed.definition.tools).toEqual([]);
  });

  it("pins no model, fallback model, or thinking level", () => {
    const parsed = parseSubagentDefinition(BUILTIN_SUBAGENT_DOCUMENT, {
      source: "builtin",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.model).toBeUndefined();
    expect(parsed.definition.fallbackModels).toBeUndefined();
    expect(parsed.definition.thinkingLevel).toBeUndefined();
    expect("maxTurns" in parsed.definition).toBe(false);
  });

  it("carries no role-specific instruction", () => {
    for (const role of [
      "explorer",
      "code-reviewer",
      "test-runner",
      "fixer",
      "ui-designer",
    ]) {
      expect(BUILTIN_SUBAGENT_DOCUMENT).not.toContain(`name: ${role}`);
    }
    expect(BUILTIN_SUBAGENT_DOCUMENT).toContain("general-purpose");
  });
});

describe("fallbackBuiltinDefinitions", () => {
  it("emits exactly the two shipped builtins, keyed by their Task handles", () => {
    const definitions = fallbackBuiltinDefinitions();
    expect(definitions.map((item) => item.name)).toEqual([BUILTIN_SUBAGENT_NAME, BUILTIN_NEXUS_NAME]);
    for (const definition of definitions) {
      expect(definition.source).toBe("builtin");
      expect(definition.inheritTools).toBe(true);
      expect(definition.model).toBeUndefined();
      expect(definition.thinkingLevel).toBeUndefined();
      expect(definition.prompt.trim().length).toBeGreaterThan(0);
      // No delegate turn cap (ADR 0253).
      expect("maxTurns" in definition).toBe(false);
    }
  });
});
