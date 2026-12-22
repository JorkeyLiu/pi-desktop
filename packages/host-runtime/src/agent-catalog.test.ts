import { degradedAgentCatalog, type AgentDefinition } from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";

import {
  fallbackAgentCatalog,
  knownProviderModelIds,
  rootAgentPinCandidates,
} from "./agent-catalog.js";

describe("fallbackAgentCatalog", () => {
  it("is exactly the shared degraded catalog (empty organization)", () => {
    expect(fallbackAgentCatalog()).toEqual(degradedAgentCatalog());
    expect(fallbackAgentCatalog().organization).toEqual({ parents: {} });
  });
});

describe("knownProviderModelIds", () => {
  it("lowercases known ids and treats an absent/empty list as unknown", () => {
    expect(knownProviderModelIds({ models: [{ id: " GPT-A " }, { id: "gpt-b" }] })).toEqual(
      new Set(["gpt-a", "gpt-b"]),
    );
    expect(knownProviderModelIds({ models: [] })).toBeUndefined();
    expect(knownProviderModelIds({})).toBeUndefined();
    expect(knownProviderModelIds(undefined)).toBeUndefined();
    expect(knownProviderModelIds(null)).toBeUndefined();
  });
});

describe("rootAgentPinCandidates", () => {
  const definition: Pick<AgentDefinition, "model" | "fallbackModels"> = {
    model: { providerId: "vendor-name", modelId: "m1" },
    fallbackModels: [
      { providerId: "gone", modelId: "m2" },
      { providerId: "p2", modelId: "m3" },
    ],
  };

  it("keeps [model, ...fallbackModels] order and replaces providerId with the row id", () => {
    const rows = new Map([
      ["vendor-name", { id: "p1" }],
      ["p2", { id: "p2-row" }],
    ]);
    const candidates = rootAgentPinCandidates(definition, (providerId) => rows.get(providerId));
    expect(candidates.map(({ pin }) => pin)).toEqual([
      { providerId: "p1", modelId: "m1" },
      { providerId: "p2-row", modelId: "m3" },
    ]);
    expect(candidates.map(({ row }) => row.id)).toEqual(["p1", "p2-row"]);
  });

  it("returns no candidates for a definition without pins", () => {
    expect(rootAgentPinCandidates(undefined, () => undefined)).toEqual([]);
    expect(rootAgentPinCandidates({}, () => undefined)).toEqual([]);
  });
});
