import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AGENT_ID_PATTERN,
  AGENT_RPC_METHODS,
  BUILTIN_DEFAULT_AGENT_PROMPT,
  BUILTIN_AGENT_ORGANIZATION,
  BUILTIN_DEFAULT_AGENT,
  agentOrganizationChildren,
  agentOrganizationDescendants,
  agentToolsLabel,
  availableAgents,
  builtinAgentDefinitions,
  degradedAgentCatalog,
  canAgentDelegateTo,
  isAgentEnabled,
  isValidAgentId,
  isValidAgentOrganization,
  parseAgentDefinition,
  resolveAgentLaunch,
  resolveAgentToolNames,
  validateAgentOrganization,
  type AgentDefinition,
  type AgentOrganization,
} from "./agent-definition.js";

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "inspector",
    name: "Inspector",
    description: "Read-only investigation.",
    prompt: "Investigate and report evidence.",
    tools: ["Read", "Grep"],
    scope: "global",
    ...overrides,
  };
}

const org = (parents: Record<string, string>): AgentOrganization => ({ parents });

describe("agent id grammar", () => {
  it("accepts the primary grammar up to 64 chars", () => {
    for (const id of ["default", "general", "code-reviewer", "a".repeat(64)]) {
      expect(isValidAgentId(id)).toBe(true);
      expect(AGENT_ID_PATTERN.test(id)).toBe(true);
    }
  });

  it("rejects derived, reserved, and malformed identities", () => {
    for (const id of ["", "Plan", "code_reviewer", "-code", "a".repeat(65), "plan", "goal", "chat"]) {
      expect(isValidAgentId(id)).toBe(false);
    }
    expect(AGENT_ID_PATTERN.test("plan")).toBe(true);
  });
});

describe("parseAgentDefinition", () => {
  it("parses the unified document shape with an object model pin", () => {
    const result = parseAgentDefinition(`---
id: inspector
name: Inspector
description: Read-only investigation.
tools: [Read, Glob, Grep]
model: anthropic/claude-opus-5
thinkingLevel: high
---

Investigate and report evidence.
`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.definition.id).toBe("inspector");
    expect(result.definition.name).toBe("Inspector");
    expect(result.definition.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(result.definition.model).toEqual({
      providerId: "anthropic",
      modelId: "claude-opus-5",
    });
    expect(result.definition.thinkingLevel).toBe("high");
    expect(result.warnings).toEqual([]);
  });

  it("never derives identity: a missing id fails even with a name", () => {
    const result = parseAgentDefinition(`---
name: Inspector
description: Read-only investigation.
---
Investigate.
`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toContain("missing `id`");
  });

  it("treats tools as three states: absent is *, [] is none, list is explicit", () => {
    const absent = parseAgentDefinition(`---
id: ambient
description: Ambient agent.
---
Do work.`);
    expect(absent.ok && absent.definition.tools).toBe("*");

    const none = parseAgentDefinition(`---
id: nexus
description: Pure coordinator.
tools: []
---
Coordinate.`);
    expect(none.ok && none.definition.tools).toEqual([]);

    const star = parseAgentDefinition(`---
id: general
description: General agent.
tools: "*"
---
Do work.`);
    expect(star.ok && star.definition.tools).toBe("*");

    const mixed = parseAgentDefinition(`---
id: bad
description: Bad agent.
tools: ["*", Read]
---
Do work.`);
    expect(mixed.ok).toBe(false);
  });

  it("ignores retired keys and non-ordinary tools with warnings", () => {
    const result = parseAgentDefinition(`---
id: nexus
description: Coordinator.
tools: [Task, Read, inherit]
canDelegate: true
inheritTools: true
permission: auto
availability: both
parent: main
---
Coordinate.`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.definition.tools).toEqual(["Read"]);
    expect(result.warnings.length).toBeGreaterThanOrEqual(6);
    expect(result.warnings.join(" ")).toContain("retired");
  });

  it("falls back the display name to the id when name is absent", () => {
    const result = parseAgentDefinition(`---
id: scout
description: Scouting agent.
---
Scout.`);
    expect(result.ok && result.definition.name).toBe("scout");
  });
});

describe("parseAgentDefinition model pins and caps (migrated parser coverage)", () => {
  it("accepts the explicit provider spelling and keeps slashes in model ids", () => {
    const result = parseAgentDefinition(`---
id: pinned
description: Pinned agent.
provider: openrouter
model: vendor/org/second
---
Pinned.`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.definition.model).toEqual({ providerId: "openrouter", modelId: "vendor/org/second" });
  });

  it("fails on a model pin it cannot resolve to a provider", () => {
    const result = parseAgentDefinition(`---
id: broken
description: Broken agent.
model: noslash
---
Broken.`);
    expect(result.ok).toBe(false);
  });

  it("reads ordered fallback pins and rejects a malformed fallback", () => {
    const ok = parseAgentDefinition(`---
id: chained
description: Chained agent.
model: vendor/first
fallbackModels: [vendor/second, other/third]
---
Chained.`);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.definition.fallbackModels).toEqual([
        { providerId: "vendor", modelId: "second" },
        { providerId: "other", modelId: "third" },
      ]);
    }
    const bad = parseAgentDefinition(`---
id: chained
description: Chained agent.
model: vendor/first
fallbackModels: [noslash]
---
Chained.`);
    expect(bad.ok).toBe(false);
  });

  it("treats absent, none, and zero output caps as following the model, and clamps above the ceiling", () => {
    for (const declared of ["", "maxTokens: none", "maxTokens: 0"]) {
      const result = parseAgentDefinition(`---
id: capped
description: Capped agent.
${declared}
---
Capped.`);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.definition.maxTokens).toBeUndefined();
    }
    const clamped = parseAgentDefinition(`---
id: capped
description: Capped agent.
maxTokens: 999999999
---
Capped.`);
    expect(clamped.ok).toBe(true);
    if (clamped.ok) expect(clamped.definition.maxTokens).toBe(200_000);
    expect(clamped.ok && clamped.warnings.join(" ")).toContain("clamping");
  });

  it("clamps timeout overrides and ignores unrecognized frontmatter without failing", () => {
    const result = parseAgentDefinition(`---
id: timed
description: Timed agent.
idleTimeout: 1
maxDuration: 99999999
maxTurns: 3
---
Timed.`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.definition.idleTimeoutSeconds).toBe(10);
    expect(result.definition.maxDurationSeconds).toBe(21_600);
  });

  it("fails a document with no frontmatter at all on missing identity fields", () => {
    const result = parseAgentDefinition("Just a body with no header.");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toContain("missing `id`");
    expect(result.errors.join(" ")).toContain("missing `description`");
  });
});

describe("resolveAgentToolNames", () => {
  const env = ["Read", "Bash", "Task", "TaskWait", "EnterPlanMode", "Skill"];

  it("expands * to applicable ordinary tools only", () => {
    expect(resolveAgentToolNames({ tools: "*" }, env)).toEqual(["Read", "Bash", "Skill"]);
  });

  it("keeps explicit lists but strips non-ordinary names", () => {
    expect(resolveAgentToolNames({ tools: ["Task", "Read", "Read"] }, env)).toEqual(["Read"]);
    expect(resolveAgentToolNames({ tools: [] }, env)).toEqual([]);
    expect(agentToolsLabel({ tools: "*" })).toBe("*");
    expect(agentToolsLabel({ tools: [] })).toBe("none");
  });
});

describe("organization validation", () => {
  it("accepts dangling references and a bare forest", () => {
    expect(isValidAgentOrganization(org({ inspector: "nexus" }))).toBe(true);
    expect(isValidAgentOrganization(org({}))).toBe(true);
    expect(validateAgentOrganization(org({ inspector: "nexus" }))).toEqual([]);
  });

  it("rejects self-parentage and long cycles over all mapped ids", () => {
    const selfIssues = validateAgentOrganization(org({ nexus: "nexus" }));
    expect(selfIssues.map((i) => i.kind)).toContain("self-parent");

    const cycleIssues = validateAgentOrganization(
      org({ a: "c", b: "a", c: "b", d: "a" }),
    );
    expect(cycleIssues.some((i) => i.kind === "cycle" && i.cycle?.includes("a"))).toBe(true);
    expect(isValidAgentOrganization(org({ a: "c", b: "a", c: "b" }))).toBe(false);
  });

  it("rejects invalid ids in either position", () => {
    const issues = validateAgentOrganization(org({ "Bad Id": "main", scout: "Not Valid" }));
    expect(issues.map((i) => i.kind)).toEqual(
      expect.arrayContaining(["invalid-id", "invalid-parent-id"]),
    );
  });
});

describe("organization descendants and delegation", () => {
  const tree = org({
    nexus: "main",
    inspector: "nexus",
    manifestor: "nexus",
    validation: "inspector",
    auditor: "main",
  });

  it("computes strict descendants, children sorted", () => {
    expect(agentOrganizationChildren(tree, "nexus")).toEqual(["inspector", "manifestor"]);
    expect(agentOrganizationDescendants(tree, "main")).toContain("validation");
    expect(agentOrganizationDescendants(tree, "main")).not.toContain("main");
    expect(agentOrganizationDescendants(tree, "inspector")).toEqual(["validation"]);
  });

  it("allows an ancestor to delegate to any reachable descendant, never sideways, up, or to self", () => {
    expect(canAgentDelegateTo(tree, "main", "inspector")).toBe(true);
    expect(canAgentDelegateTo(tree, "nexus", "manifestor")).toBe(true);
    expect(canAgentDelegateTo(tree, "inspector", "manifestor")).toBe(false);
    expect(canAgentDelegateTo(tree, "inspector", "nexus")).toBe(false);
    expect(canAgentDelegateTo(tree, "nexus", "nexus")).toBe(false);
  });

  it("does not penetrate a missing or disabled intermediate node", () => {
    const available = new Set(["main", "inspector", "manifestor", "validation", "auditor"]);
    expect(agentOrganizationDescendants(tree, "main", available)).toEqual(
      expect.arrayContaining(["auditor"]),
    );
    expect(agentOrganizationDescendants(tree, "main", available)).not.toContain("inspector");
    expect(canAgentDelegateTo(tree, "main", "inspector", available)).toBe(false);
    expect(canAgentDelegateTo(tree, "inspector", "validation", available)).toBe(true);
  });

  it("is cycle-safe even on an invalid organization", () => {
    const cyclic = org({ a: "b", b: "a" });
    expect(canAgentDelegateTo(cyclic, "a", "b")).toBe(true);
    expect(canAgentDelegateTo(cyclic, "a", "a")).toBe(false);
  });
});

describe("builtins and launch resolution", () => {
  it("ships only default and general, with general under default", () => {
    const builtins = builtinAgentDefinitions();
    expect(builtins.map((a) => a.id)).toEqual(["default", "general"]);
    expect(builtins[0]).toEqual(BUILTIN_DEFAULT_AGENT);
    expect(BUILTIN_AGENT_ORGANIZATION).toEqual({ parents: { general: "default" } });
    expect(canAgentDelegateTo(BUILTIN_AGENT_ORGANIZATION, "default", "general")).toBe(true);
  });

  it("degrades to builtin definitions with an EMPTY organization, never the builtin edges", () => {
    const catalog = degradedAgentCatalog();
    expect(catalog.agents.map((a) => a.id)).toEqual(["default", "general"]);
    expect(catalog.organization).toEqual({ parents: {} });
    expect(canAgentDelegateTo(catalog.organization, "default", "general")).toBe(false);
    expect(catalog.diagnostics).toHaveLength(1);
    expect(catalog.diagnostics[0].message).toContain("unavailable");
  });

  it("launches any enabled agent directly by id, never by display name", () => {
    const catalog = { agents: [BUILTIN_DEFAULT_AGENT, definition()] };
    expect(resolveAgentLaunch(catalog, "inspector").agentId).toBe("inspector");
    expect(resolveAgentLaunch(catalog, "Inspector").agentId).toBe("default");
    expect(resolveAgentLaunch(catalog, "Inspector").fallbackReason).toBe("missing");
  });

  it("falls back to the builtin default for disabled, missing, legacy, and unavailable", () => {
    const disabled = { agents: [BUILTIN_DEFAULT_AGENT, definition({ enabled: false })] };
    expect(resolveAgentLaunch(disabled, "inspector").fallbackReason).toBe("disabled");
    expect(resolveAgentLaunch({ agents: [BUILTIN_DEFAULT_AGENT] }, "ghost").prompt).toBe(
      BUILTIN_DEFAULT_AGENT_PROMPT,
    );
    expect(resolveAgentLaunch({ agents: [BUILTIN_DEFAULT_AGENT] }, "plan").agentId).toBe("default");
    expect(resolveAgentLaunch(undefined, "inspector").fallbackReason).toBe("unavailable");
  });

  it("honors a user definition that shadows the builtin id", () => {
    const shadow = definition({ id: "default", name: "Mine", prompt: "My default persona." });
    const resolved = resolveAgentLaunch({ agents: [shadow] }, "default");
    expect(resolved.agentId).toBe("default");
    expect(resolved.definition.name).toBe("Mine");
    expect(resolved.prompt).toBe("My default persona.");
  });

  it("resolves a definition that carries a blank display name by id only", () => {
    const nameless = definition({ id: "scout", name: "" });
    expect(resolveAgentLaunch({ agents: [nameless] }, "scout").agentId).toBe("scout");
  });

  it("keeps the matched identity but never returns a blank prompt", () => {
    const blank = definition({ id: "hollow", prompt: "   " });
    const resolved = resolveAgentLaunch({ agents: [blank] }, "hollow");
    expect(resolved.agentId).toBe("hollow");
    expect(resolved.prompt).toBe(BUILTIN_DEFAULT_AGENT_PROMPT);
  });

  it("matches the host's builtin default prompt literal", () => {
    const source = readFileSync(
      new URL("../../../crates/host-core/src/agents.rs", import.meta.url),
      "utf8",
    );
    const literal = source.match(/pub const BUILTIN_DEFAULT_AGENT_PROMPT: &str =\s*"((?:[^"\\]|\\.)*)";/);
    expect(literal, "host-core no longer declares the builtin prompt literal").not.toBeNull();
    expect(JSON.parse(`"${literal![1]}"`)).toBe(BUILTIN_DEFAULT_AGENT_PROMPT);
  });

  it("lists only enabled agents for direct launch", () => {
    const catalog = {
      agents: [BUILTIN_DEFAULT_AGENT, definition(), definition({ id: "off", enabled: false })],
    };
    expect(availableAgents(catalog).map((a) => a.id)).toEqual(["default", "inspector"]);
    expect(isAgentEnabled(definition())).toBe(true);
  });
});

describe("RPC method names", () => {
  it("locks the unified agents.* family", () => {
    expect(Object.values(AGENT_RPC_METHODS)).toEqual([
      "agents.catalog",
      "agents.list",
      "agents.read",
      "agents.create",
      "agents.update",
      "agents.remove",
      "agents.setEnabled",
      "agents.resetEnabled",
      "agents.transfer",
      "agents.organization.get",
      "agents.organization.set",
    ]);
  });
});
