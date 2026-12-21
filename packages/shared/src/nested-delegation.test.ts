/**
 * Contract tests for bounded nested delegation (ADR 0353): the explicit
 * `canDelegate` capability on subagent definitions, the scoped delegation
 * tool set it grants, a user-defined delegating definition, and the user-direct
 * steer/continue wire shapes.
 */

import { describe, expect, it } from "vitest";
import {
  parseSubagentDefinition,
  resolveSubagentToolNames,
  SUBAGENT_DELEGATION_TOOLS,
} from "./subagent-definition.js";
import { fallbackBuiltinDefinitions } from "./subagent-presets.js";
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

describe("user-defined delegating coordinator", () => {
  it("loads a user `nexus` definition with canDelegate; the only builtin is general", () => {
    // A delegating `nexus` is the user's own global definition
    // (`~/.agents/subagents/*.md`), never a shipped builtin: parse the same
    // document shape a user file carries, sourced as "user".
    const document = [
      "---",
      "name: nexus",
      "description: A coordinating subagent that decomposes work and delegates leaf tasks.",
      "tools: inherit",
      "canDelegate: true",
      "---",
      "",
      "You are a coordinating subagent. Decompose and delegate.",
      "",
    ].join("\n");
    const parsed = parseSubagentDefinition(document, { source: "user" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.name).toBe("nexus");
    expect(parsed.definition.source).toBe("user");
    expect(parsed.definition.canDelegate).toBe(true);
    expect(parsed.definition.inheritTools).toBe(true);
    const builtins = fallbackBuiltinDefinitions();
    expect(builtins.map((d) => d.name)).toEqual(["general"]);
    expect(builtins[0]?.canDelegate ?? false).toBe(false);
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
