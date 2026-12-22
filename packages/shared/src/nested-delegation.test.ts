/**
 * Contract tests for organization-derived nested delegation (ADR 0354):
 * delegation candidacy comes from the single-parent forest relative to the
 * caller, never from a definition flag; delegation tool names are excluded
 * from ordinary-tool resolution; and the user-direct steer/continue wire
 * shapes survive unchanged (execution control, not definition surface).
 */
import { describe, expect, it } from "vitest";
import {
  AGENT_DELEGATION_TOOLS,
  agentOrganizationDescendants,
  builtinAgentDefinitions,
  canAgentDelegateTo,
  parseAgentDefinition,
  resolveAgentToolNames,
  type AgentOrganization,
} from "./agent-definition.js";
import { IPC } from "./protocol.js";
import type {
  AgentContinueSubagentRequest,
  AgentContinueSubagentResponse,
  AgentSteerSubagentRequest,
  AgentSteerSubagentResponse,
} from "./types/agent.js";

const org = (parents: Record<string, string>): AgentOrganization => ({ parents });

describe("organization-derived delegation candidacy", () => {
  it("derives candidacy from position in the forest, in both directions", () => {
    const tree = org({ nexus: "main", leaf: "nexus", general: "default" });
    expect(canAgentDelegateTo(tree, "main", "nexus")).toBe(true);
    expect(canAgentDelegateTo(tree, "main", "leaf")).toBe(true);
    expect(canAgentDelegateTo(tree, "nexus", "leaf")).toBe(true);
    expect(canAgentDelegateTo(tree, "leaf", "nexus")).toBe(false);
    expect(canAgentDelegateTo(tree, "nexus", "main")).toBe(false);
    expect(canAgentDelegateTo(tree, "nexus", "nexus")).toBe(false);
  });

  it("has no depth limit: a chain deeper than two edges delegates edge by edge", () => {
    const deep = org({ a: "root", b: "a", c: "b", d: "c" });
    expect(agentOrganizationDescendants(deep, "root")).toEqual(
      expect.arrayContaining(["a", "b", "c", "d"]),
    );
    expect(canAgentDelegateTo(deep, "c", "d")).toBe(true);
    expect(canAgentDelegateTo(deep, "root", "d")).toBe(true);
  });

  it("cannot penetrate a missing or disabled intermediate node, but the subtree can still delegate below it", () => {
    const tree = org({ nexus: "main", leaf: "nexus" });
    const enabled = new Set(["main", "leaf"]); // nexus missing/disabled here
    expect(canAgentDelegateTo(tree, "main", "leaf", enabled)).toBe(false);
    expect(canAgentDelegateTo(tree, "nexus", "leaf", enabled)).toBe(true);
    // Without an availability set, every mapped id counts as present.
    expect(canAgentDelegateTo(tree, "main", "leaf")).toBe(true);
  });

  it("ships general under default and no other builtin relationship", () => {
    const builtins = builtinAgentDefinitions();
    expect(builtins.map((a) => a.id)).toEqual(["default", "general"]);
    expect(canAgentDelegateTo(org({ general: "default" }), "default", "general")).toBe(true);
    expect(canAgentDelegateTo(org({}), "default", "general")).toBe(false);
  });
});

describe("delegation tools are never ordinary tools", () => {
  it("declares exactly Task/TaskWait/TaskList/TaskStop/TaskSteer", () => {
    expect([...AGENT_DELEGATION_TOOLS]).toEqual([
      "Task",
      "TaskWait",
      "TaskList",
      "TaskStop",
      "TaskSteer",
    ]);
  });

  it("keeps delegation tools out of `*` expansion and explicit lists, ordinary scoops intact", () => {
    const env = ["Read", "Bash", ...AGENT_DELEGATION_TOOLS, "asktool"];
    expect(resolveAgentToolNames({ tools: "*" }, env)).toEqual(["Read", "Bash"]);
    expect(resolveAgentToolNames({ tools: ["Bash", "Task"] }, env)).toEqual(["Bash"]);
  });

  it("a user coordinator definition carries no delegation flag; retired keys are diagnosed, not honored", () => {
    const parsed = parseAgentDefinition(`---
id: nexus
description: A coordinating agent that decomposes work and delegates.
tools: []
canDelegate: true
---
Coordinate and delegate slices.`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.id).toBe("nexus");
    expect(parsed.definition.tools).toEqual([]);
    expect(parsed.definition).not.toHaveProperty("canDelegate");
    expect(parsed.warnings.join(" ")).toContain("retired");
    expect(parsed.warnings.join(" ")).toContain("candelegate");
  });
});

describe("user-direct subagent input wire contract", () => {
  it("exposes the steer/continue channels beside stop-subagents", () => {
    expect(IPC.invoke.agentSteerSubagent).toBe("pi-desktop/agent/steer-subagent");
    expect(IPC.invoke.agentContinueSubagent).toBe("pi-desktop/agent/continue-subagent");
    expect(IPC.invoke.agentStopSubagents).toBe("pi-desktop/agent/stop-subagents");
  });

  it("carries the fixed request/response shapes", () => {
    const steer: AgentSteerSubagentRequest = {
      sessionId: "s1",
      delegationId: "d1",
      content: "change direction",
      messageId: "m1",
      expectedTurnId: "t1",
    };
    const steerResponse: AgentSteerSubagentResponse = {
      accepted: true,
      delegationId: "d1",
      turnId: "t2",
    };
    const cont: AgentContinueSubagentRequest = { ...steer };
    const continueResponse: AgentContinueSubagentResponse = {
      accepted: true,
      delegationId: "d2",
    };
    expect([steer, steerResponse, cont, continueResponse]).toBeTruthy();
  });
});
