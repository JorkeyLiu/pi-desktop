import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRIMARY_AGENT_ID,
  migratePrimaryAgentSettings,
  normalizePrimaryAgentRef,
  parsePrimaryAgentMarkdown,
  primaryAgentIdFromFile,
  resolvePrimaryAgentCatalog,
  type PrimaryAgentDefinition,
} from "./primary-agents.js";

const builtin: PrimaryAgentDefinition = {
  id: BUILTIN_PRIMARY_AGENT_ID,
  name: "Agent",
  description: "Default primary agent.",
  prompt: "You are PI-Desktop, a coding agent.",
  scope: "builtin",
};

describe("primary agent markdown", () => {
  it("derives the id from the file name when frontmatter is absent", () => {
    const { agent } = parsePrimaryAgentMarkdown("Code-Reviewer.md", "Review code carefully.", "global");
    expect(agent?.id).toBe("code-reviewer");
    expect(agent?.name).toBe("Code-Reviewer");
    expect(agent?.prompt).toBe("Review code carefully.");
  });

  it("reads optional frontmatter and rejects empty prompts", () => {
    const { agent } = parsePrimaryAgentMarkdown(
      "helper.md",
      '---\nname: Helper\ndescription: Helps out\n---\nDo helpful things.',
      "project",
    );
    expect(agent?.id).toBe("helper");
    expect(agent?.description).toBe("Helps out");
    expect(parsePrimaryAgentMarkdown("empty.md", "   \n", "global").agent).toBeNull();
  });

  it("derives ids from stems", () => {
    expect(primaryAgentIdFromFile("My Agent.md")).toBe("my-agent");
  });
});

describe("primary agent catalog precedence", () => {
  it("resolves project > global > builtin by id", () => {
    const catalog = resolvePrimaryAgentCatalog({
      builtin,
      global: [{ ...builtin, prompt: "global override", scope: "global" }],
      project: [{ ...builtin, prompt: "project override", scope: "project" }],
    });
    expect(catalog.agents.find((entry) => entry.id === "agent")?.prompt).toBe("project override");
  });
});

describe("primary agent migration", () => {
  it("maps legacy plan/goal/chat to the builtin agent", () => {
    expect(normalizePrimaryAgentRef("plan")).toBe("agent");
    expect(normalizePrimaryAgentRef("goal")).toBe("agent");
    expect(normalizePrimaryAgentRef("chat")).toBe("agent");
    expect(normalizePrimaryAgentRef("code-reviewer")).toBe("code-reviewer");
  });

  it("migrates legacy defaultMode settings", () => {
    expect(migratePrimaryAgentSettings({ defaultMode: "plan" })).toEqual({
      agentId: "agent",
      changed: true,
    });
    expect(migratePrimaryAgentSettings({ defaultAgentId: "helper" })).toEqual({
      agentId: "helper",
      changed: false,
    });
  });
});
