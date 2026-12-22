import { describe, expect, it } from "vitest";
import {
  MODEL_SELECTION_SOURCES,
  isModelSelectionSource,
  type AgentSteerRequest,
  type ModelSelectionSource,
  type SessionSummary,
} from "./index.js";

describe("ModelSelectionSource", () => {
  it("freezes exactly the user/agent/default vocabulary", () => {
    expect([...MODEL_SELECTION_SOURCES]).toEqual(["user", "agent", "default"]);
  });

  it("accepts only the known values", () => {
    expect(isModelSelectionSource("user")).toBe(true);
    expect(isModelSelectionSource("agent")).toBe(true);
    expect(isModelSelectionSource("default")).toBe(true);
    expect(isModelSelectionSource("automatic")).toBe(false);
    expect(isModelSelectionSource("User")).toBe(false);
    expect(isModelSelectionSource("")).toBe(false);
    expect(isModelSelectionSource(null)).toBe(false);
    expect(isModelSelectionSource(undefined)).toBe(false);
    expect(isModelSelectionSource(0)).toBe(false);
  });

  it("round-trips at the same level as providerId/modelId on a session", () => {
    const session: SessionSummary = {
      id: "s1",
      title: "t",
      messageCount: 0,
      agentId: "default",
      mode: "agent",
      thinkingLevel: "omit",
      permissionMode: "inherit",
      providerId: "p1",
      modelId: "m1",
      modelSelectionSource: "user",
      updatedAt: "2026-01-01T00:00:00Z",
      createdAt: "2026-01-01T00:00:00Z",
    };
    const parsed = JSON.parse(JSON.stringify(session)) as SessionSummary;
    expect(parsed.providerId).toBe("p1");
    expect(parsed.modelId).toBe("m1");
    expect(parsed.modelSelectionSource).toBe("user");
    expect(isModelSelectionSource(parsed.modelSelectionSource)).toBe(true);
  });

  it("keeps explicit null distinct from absent, and neither reads as user", () => {
    const withNull: SessionSummary = {
      id: "s2",
      title: "t",
      messageCount: 0,
      agentId: "default",
      mode: "agent",
      thinkingLevel: "omit",
      permissionMode: "inherit",
      modelSelectionSource: null,
      updatedAt: "2026-01-01T00:00:00Z",
      createdAt: "2026-01-01T00:00:00Z",
    };
    const parsed = JSON.parse(JSON.stringify(withNull)) as SessionSummary;
    expect(parsed.modelSelectionSource).toBe(null);
    expect(parsed.modelSelectionSource === "user").toBe(false);
    expect(isModelSelectionSource(parsed.modelSelectionSource)).toBe(false);
    delete (parsed as Partial<SessionSummary>).modelSelectionSource;
    expect(parsed.modelSelectionSource === "user").toBe(false);
  });

  it("rides beside the model fields in an agent steer selection", () => {
    const source: ModelSelectionSource = "user";
    const steer: AgentSteerRequest = {
      sessionId: "s1",
      content: "go",
      expectedTurnId: "turn-1",
      modelSelection: {
        providerId: "p1",
        modelId: "m2",
        modelSelectionSource: source,
      },
    };
    const parsed = JSON.parse(JSON.stringify(steer)) as AgentSteerRequest;
    expect(parsed.modelSelection?.modelSelectionSource).toBe("user");
    expect(parsed.modelSelection?.providerId).toBe("p1");
    expect(parsed.modelSelection?.modelId).toBe("m2");
    const automatic: AgentSteerRequest = {
      sessionId: "s1",
      content: "go",
      expectedTurnId: "turn-1",
      modelSelection: { providerId: "p1", modelId: "m2" },
    };
    const parsedAutomatic = JSON.parse(JSON.stringify(automatic)) as AgentSteerRequest;
    expect(parsedAutomatic.modelSelection?.modelSelectionSource).toBeUndefined();
    expect(parsedAutomatic.modelSelection?.modelSelectionSource === "user").toBe(false);
  });
});
