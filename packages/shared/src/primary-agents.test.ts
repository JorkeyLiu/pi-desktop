import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRIMARY_AGENT_ID,
  BUILTIN_PRIMARY_AGENT_PROMPT,
  MAIN_PRIMARY_AGENT_ID,
  MAIN_PRIMARY_AGENT_NAME,
  MAIN_PRIMARY_AGENT_PROMPT,
  MAX_PRIMARY_AGENTS,
  MAX_PRIMARY_AGENT_BYTES,
  PRIMARY_AGENT_ID_PATTERN,
  isValidPrimaryAgentId,
  availablePrimaryAgents,
  isPrimaryAgentEnabled,
  resolvePrimaryAgentFromCatalog,
  type PrimaryAgentCatalog,
  type PrimaryAgentDefinition,
} from "./primary-agents.js";

describe("primary agent id grammar", () => {
  it("accepts the ids a document may declare", () => {
    for (const id of [
      BUILTIN_PRIMARY_AGENT_ID,
      "code-reviewer",
      "scout-2",
      "agent",
      "a".repeat(64),
    ]) {
      expect(isValidPrimaryAgentId(id)).toBe(true);
    }
  });

  it("rejects forms the host never accepts", () => {
    for (const id of [
      "",
      "Code-Reviewer",
      "code_reviewer",
      "-code",
      "测试",
      "a".repeat(65),
    ]) {
      expect(isValidPrimaryAgentId(id)).toBe(false);
    }
  });

  it("matches the host bounds", () => {
    expect(MAX_PRIMARY_AGENTS).toBe(64);
    expect(MAX_PRIMARY_AGENT_BYTES).toBe(32 * 1024);
    expect(PRIMARY_AGENT_ID_PATTERN.test("a".repeat(64))).toBe(true);
    expect(PRIMARY_AGENT_ID_PATTERN.test("a".repeat(65))).toBe(false);
  });
});

describe("resolvePrimaryAgentFromCatalog", () => {
  const builtinRow: PrimaryAgentDefinition = {
    id: BUILTIN_PRIMARY_AGENT_ID,
    name: "Default",
    description: "Default primary agent.",
    prompt: BUILTIN_PRIMARY_AGENT_PROMPT,
    scope: "builtin",
  };
  const catalog = (agents: PrimaryAgentDefinition[]): PrimaryAgentCatalog => ({ agents, diagnostics: [] });
  const researcher: PrimaryAgentDefinition = {
    id: "researcher",
    name: "Researcher",
    description: "Finds primary sources.",
    prompt: "You are a careful researcher.",
    scope: "global",
  };

  it("resolves a canonical id to the definition's own id and prompt", () => {
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, researcher]), "researcher")).toEqual({
      agentId: "researcher",
      primaryAgentPrompt: "You are a careful researcher.",
    });
  });

  it("never resolves through a display name or a file name", () => {
    // Identity is the declared id only: "Research" is this definition's name,
    // not a second way to address it.
    for (const reference of ["Research", "researcher.md", "research"]) {
      expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, researcher]), reference)).toEqual({
        agentId: BUILTIN_PRIMARY_AGENT_ID,
        primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
        fallbackReason: "missing",
      });
    }
  });

  it("falls back to the builtin persona when the requested definition is switched off", () => {
    const disabled: PrimaryAgentDefinition = { ...researcher, enabled: false };
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, disabled]), "researcher")).toEqual({
      agentId: BUILTIN_PRIMARY_AGENT_ID,
      primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
      fallbackReason: "disabled",
    });
  });

  it("treats a definition without an enabled field as enabled", () => {
    expect(isPrimaryAgentEnabled(researcher)).toBe(true);
    expect(isPrimaryAgentEnabled({ enabled: false })).toBe(false);
    expect(availablePrimaryAgents(catalog([builtinRow, researcher]))).toEqual([builtinRow, researcher]);
    expect(
      availablePrimaryAgents(catalog([builtinRow, { ...researcher, enabled: false }])),
    ).toEqual([builtinRow]);
  });

  it("resolves a definition that carries no name", () => {
    const unnamed: PrimaryAgentDefinition = { ...researcher, name: undefined };
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, unnamed]), "researcher")).toEqual({
      agentId: "researcher",
      primaryAgentPrompt: "You are a careful researcher.",
    });
  });

  it("folds stored legacy modes onto the builtin persona", () => {
    for (const legacy of ["plan", "goal", "chat", ""]) {
      expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, researcher]), legacy)).toEqual({
        agentId: BUILTIN_PRIMARY_AGENT_ID,
        primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
      });
    }
  });

  it("honors a user definition that shadows the builtin id", () => {
    const shadow: PrimaryAgentDefinition = {
      id: BUILTIN_PRIMARY_AGENT_ID,
      name: "House style",
      description: "",
      prompt: "You are the team's own agent.",
      scope: "project",
    };
    expect(resolvePrimaryAgentFromCatalog(catalog([shadow, researcher]), BUILTIN_PRIMARY_AGENT_ID)).toEqual({
      agentId: BUILTIN_PRIMARY_AGENT_ID,
      primaryAgentPrompt: "You are the team's own agent.",
    });
  });

  it("falls back explicitly when the catalog cannot be read", () => {
    expect(resolvePrimaryAgentFromCatalog(undefined, "researcher")).toEqual({
      agentId: BUILTIN_PRIMARY_AGENT_ID,
      primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
      fallbackReason: "unavailable",
    });
  });

  it("falls back explicitly when no definition answers the id", () => {
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow]), "missing-agent")).toEqual({
      agentId: BUILTIN_PRIMARY_AGENT_ID,
      primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
      fallbackReason: "missing",
    });
  });

  it("keeps the matched identity but never returns a blank prompt", () => {
    const blank: PrimaryAgentDefinition = { ...researcher, prompt: "   " };
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, blank]), "researcher")).toEqual({
      agentId: "researcher",
      primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
    });
  });

  const mainRow: PrimaryAgentDefinition = {
    id: MAIN_PRIMARY_AGENT_ID,
    name: MAIN_PRIMARY_AGENT_NAME,
    description: "Root coordinator.",
    prompt: MAIN_PRIMARY_AGENT_PROMPT,
    scope: "builtin",
  };

  it("resolves the builtin main coordinator persona by its id", () => {
    expect(isValidPrimaryAgentId(MAIN_PRIMARY_AGENT_ID)).toBe(true);
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, mainRow]), MAIN_PRIMARY_AGENT_ID)).toEqual({
      agentId: MAIN_PRIMARY_AGENT_ID,
      primaryAgentPrompt: MAIN_PRIMARY_AGENT_PROMPT,
    });
    // Role split is in the prompt itself: Main = global judgment, Nexus =
    // local coordination, leaves = execution.
    expect(MAIN_PRIMARY_AGENT_PROMPT).toContain("global judgment");
    expect(MAIN_PRIMARY_AGENT_PROMPT).toContain("Nexus");
    expect(MAIN_PRIMARY_AGENT_PROMPT).toContain("leaf subagent");
    expect(MAIN_PRIMARY_AGENT_PROMPT).toContain("synthesize");
  });

  it("falls back to the builtin default, never blank, when main is absent", () => {
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow]), MAIN_PRIMARY_AGENT_ID)).toEqual({
      agentId: BUILTIN_PRIMARY_AGENT_ID,
      primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
      fallbackReason: "missing",
    });
  });

  it("honors a user definition that shadows the builtin main id", () => {
    const shadow: PrimaryAgentDefinition = {
      id: MAIN_PRIMARY_AGENT_ID,
      name: "My main",
      description: "",
      prompt: "You are our own main.",
      scope: "global",
    };
    expect(resolvePrimaryAgentFromCatalog(catalog([builtinRow, shadow]), MAIN_PRIMARY_AGENT_ID)).toEqual({
      agentId: MAIN_PRIMARY_AGENT_ID,
      primaryAgentPrompt: "You are our own main.",
    });
  });
});

describe("builtin persona parity", () => {
  it("matches the host's BUILTIN_PRIMARY_AGENT_PROMPT literal", () => {
    const source = readFileSync(
      new URL("../../../crates/host-core/src/user_primary_agents.rs", import.meta.url),
      "utf8",
    );
    const literal = source.match(/pub const BUILTIN_PRIMARY_AGENT_PROMPT: &str =\s*"((?:[^"\\]|\\.)*)";/);
    expect(literal, "host-core no longer declares BUILTIN_PRIMARY_AGENT_PROMPT").not.toBeNull();
    expect(JSON.parse(`"${literal![1]}"`)).toBe(BUILTIN_PRIMARY_AGENT_PROMPT);
  });

  it("matches the host's MAIN_PRIMARY_AGENT_PROMPT literal", () => {
    const source = readFileSync(
      new URL("../../../crates/host-core/src/user_primary_agents.rs", import.meta.url),
      "utf8",
    );
    const literal = source.match(/pub const MAIN_PRIMARY_AGENT_PROMPT: &str =\s*"((?:[^"\\]|\\.)*)";/);
    expect(literal, "host-core no longer declares MAIN_PRIMARY_AGENT_PROMPT").not.toBeNull();
    expect(JSON.parse(`"${literal![1]}"`)).toBe(MAIN_PRIMARY_AGENT_PROMPT);
  });
});
