/**
 * Contract tests for bounded nested delegation (ADR 0353): the explicit
 * `canDelegate` capability on subagent definitions, the scoped delegation
 * tool set it grants, the shipped `nexus` builtin, and the user-direct
 * steer/continue wire shapes.
 */

import { describe, expect, it } from "vitest";
import {
  parseSubagentDefinition,
  resolveSubagentToolNames,
  SUBAGENT_DELEGATION_TOOLS,
} from "./subagent-definition.js";
import {
  BUILTIN_NEXUS_DOCUMENT,
  BUILTIN_NEXUS_NAME,
  fallbackBuiltinDefinitions,
} from "./subagent-presets.js";
import { IPC } from "./protocol.js";
import type {
  AgentContinueSubagentRequest,
  AgentContinueSubagentResponse,
  AgentSteerSubagentRequest,
  AgentSteerSubagentResponse,
} from "./types/agent.js";

function parse(raw: string) {
  const parsed = parseSubagentDefinition(raw, { source: "user", fallbackName: "probe" });
  expect(parsed.ok).toBe(true);
  return parsed.ok ? parsed.definition : undefined!;
}

describe("canDelegate definition capability", () => {
  it("defaults to false when undeclared", () => {
    const definition = parse(`---
name: probe
description: A probe delegate.
tools: inherit
---

Probe body.`);
    expect(definition.canDelegate).toBeUndefined();
    // The resolved helper view treats absence as no delegation.
    expect(definition.canDelegate ?? false).toBe(false);
  });

  it("parses canDelegate: true", () => {
    const definition = parse(`---
name: probe
description: A probe delegate.
tools: inherit
canDelegate: true
---

Probe body.`);
    expect(definition.canDelegate).toBe(true);
  });

  it("parses canDelegate: false explicitly", () => {
    const definition = parse(`---
name: probe
description: A probe delegate.
tools: inherit
canDelegate: false
---

Probe body.`);
    expect(definition.canDelegate).toBe(false);
  });

  it("ignores unrecognized canDelegate spellings with a warning, keeping the default", () => {
    const parsed = parseSubagentDefinition(
      `---
name: probe
description: A probe delegate.
tools: inherit
canDelegate: yes
---

Probe body.`,
      { source: "user", fallbackName: "probe" },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.canDelegate).toBeUndefined();
    expect(parsed.warnings.join(" ")).toContain("canDelegate");
  });
});

describe("scoped delegation tools", () => {
  const parentCatalog = ["Read", "Bash", "Task", "TaskWait", "TaskList", "TaskStop", "TaskSteer", "asktool"];

  it("grants the five delegation tools only to a canDelegate definition", () => {
    const delegating = parse(`---
name: probe
description: A probe delegate.
tools: inherit
canDelegate: true
---

Probe body.`);
    const resolved = resolveSubagentToolNames(delegating, parentCatalog);
    for (const tool of SUBAGENT_DELEGATION_TOOLS) {
      expect(resolved).toContain(tool);
    }
    // Non-delegation denials still apply.
    expect(resolved).not.toContain("asktool");
  });

  it("keeps delegation tools denied for an ordinary definition", () => {
    const ordinary = parse(`---
name: probe
description: A probe delegate.
tools: inherit
---

Probe body.`);
    const resolved = resolveSubagentToolNames(ordinary, parentCatalog);
    for (const tool of SUBAGENT_DELEGATION_TOOLS) {
      expect(resolved).not.toContain(tool);
    }
  });

  it("declares exactly Task/TaskWait/TaskList/TaskStop/TaskSteer", () => {
    expect([...SUBAGENT_DELEGATION_TOOLS]).toEqual([
      "Task",
      "TaskWait",
      "TaskList",
      "TaskStop",
      "TaskSteer",
    ]);
  });
});

describe("builtin nexus", () => {
  it("ships as a delegating builtin beside general", () => {
    expect(BUILTIN_NEXUS_NAME).toBe("nexus");
    const parsed = parseSubagentDefinition(BUILTIN_NEXUS_DOCUMENT, { source: "builtin" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.name).toBe("nexus");
    expect(parsed.definition.source).toBe("builtin");
    expect(parsed.definition.canDelegate).toBe(true);
    expect(parsed.definition.inheritTools).toBe(true);
    const names = fallbackBuiltinDefinitions().map((d) => d.name);
    expect(names).toContain("general");
    expect(names).toContain("nexus");
    const general = fallbackBuiltinDefinitions().find((d) => d.name === "general");
    expect(general?.canDelegate ?? false).toBe(false);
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
