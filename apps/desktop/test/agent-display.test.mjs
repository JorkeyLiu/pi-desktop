/**
 * Unified agent display resolution.
 *
 * Availability is the only listing rule: any enabled agent is directly
 * startable regardless of organization. A pending catalog never announces a
 * fallback, and a switched-off user `default` still leaves a builtin row.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  agentDisplayLabel,
  agentDisplayName,
  agentEffectiveId,
  agentSelectableAgents,
  agentSwitchModelConfig,
} = await import("../src/lib/agent-display.ts");
const { BUILTIN_DEFAULT_AGENT } = await import("@pi-desktop/shared");

const t = (key) => {
  if (key === "primaryAgent.builtinName") return "Default";
  if (key === "primaryAgent.builtinGeneralName") return "General";
  return key;
};

const agent = (over = {}) => ({
  id: "nexus",
  name: "Nexus",
  description: "",
  prompt: "Be nexus.",
  tools: "*",
  scope: "global",
  ...over,
});

test("builtin labels are localized without renaming user definitions", () => {
  assert.equal(
    agentDisplayName({ id: "default", name: "Default", scope: "builtin" }, t),
    "Default",
  );
  assert.equal(
    agentDisplayName({ id: "general", name: "General", scope: "builtin" }, t),
    "General",
  );
  assert.equal(agentDisplayName(agent(), t), "Nexus");
  assert.equal(
    agentDisplayName({ id: "custom", name: "", scope: "project" }, t),
    "custom",
  );
});

test("a pending catalog keeps the stored id and never announces a fallback", () => {
  assert.equal(agentEffectiveId("nexus", undefined), "nexus");
  assert.equal(agentEffectiveId(undefined, undefined), "default");
  assert.equal(agentDisplayLabel("nexus", undefined, t), "nexus");
  assert.equal(agentDisplayLabel("default", undefined, t), "Default");
});

test("once the catalog answers, missing or disabled ids resolve to the builtin", () => {
  const catalog = [agent(), agent({ id: "off", name: "Off", enabled: false })];
  assert.equal(agentEffectiveId("nexus", catalog), "nexus");
  assert.equal(agentEffectiveId("gone", catalog), "default");
  assert.equal(agentEffectiveId("off", catalog), "default");
  assert.equal(agentDisplayLabel("gone", catalog, t), "Default");
  assert.equal(agentDisplayLabel("nexus", catalog, t), "Nexus");
});

test("selectable agents are every enabled agent, root or not, plus the builtin fallback row", () => {
  const child = agent({ id: "child", name: "Child" });
  const off = agent({ id: "off", name: "Off", enabled: false });
  const ids = (rows) => rows.map((row) => row.id);
  assert.deepEqual(ids(agentSelectableAgents("child", [child, off])), ["child"]);
  // A switched-off user file shadowing `default` replaces the builtin row:
  // the fallback row is appended so the default identity stays offered.
  const shadowed = agentSelectableAgents("gone", [
    { ...agent({ id: "default", name: "Mine" }), enabled: false },
    child,
  ]);
  assert.deepEqual(ids(shadowed), ["child", "default"]);
  assert.equal(shadowed.at(-1).scope, BUILTIN_DEFAULT_AGENT.scope);
  // No duplicate fallback row when the builtin itself is available.
  const withBuiltin = agentSelectableAgents("gone", [BUILTIN_DEFAULT_AGENT, child]);
  assert.deepEqual(ids(withBuiltin), ["default", "child"]);
});

test("agent switch model config prefers the agent pin, else keeps session values", () => {
  const current = { providerId: "cur-p", modelId: "cur-m", thinkingLevel: "low" };
  const pinned = agentSwitchModelConfig(
    {
      model: { providerId: "agent-p", modelId: "agent-m" },
      thinkingLevel: "high",
    },
    current,
  );
  assert.deepEqual(pinned, {
    providerId: "agent-p",
    modelId: "agent-m",
    thinkingLevel: "high",
    modelSelectionSource: "agent",
  });
  const unpinned = agentSwitchModelConfig({ thinkingLevel: "omit" }, current);
  assert.deepEqual(unpinned, {
    providerId: "cur-p",
    modelId: "cur-m",
    thinkingLevel: "low",
  });
  // Keeping current values untouched must not be labelled "user" or "agent".
  assert.equal(unpinned.modelSelectionSource, undefined);
  const empty = agentSwitchModelConfig({}, {});
  assert.equal(empty.modelSelectionSource, undefined);
  assert.equal(empty.providerId, undefined);
  assert.equal(empty.thinkingLevel, undefined);
});
