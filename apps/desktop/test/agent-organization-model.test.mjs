/**
 * Renderer organization model: one global child->parent map, edited as a
 * draft and saved whole. Cycles/self-parentage block; dangling references
 * are grey legal state, never errors; a disabled intermediate blocks
 * delegation reach without touching the map or direct startability.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  agentsById,
  canReachInView,
  hasDanglingParent,
  isAvailableAgent,
  organizationIssues,
  parentChoicesFor,
  withParentChoice,
} = await import("../src/components/settings/agent-organization-model.ts");
const { availableAgents } = await import("@pi-desktop/shared");

const agent = (id, over = {}) => ({
  id,
  name: id,
  description: "",
  prompt: `You are ${id}.`,
  tools: "*",
  scope: "global",
  ...over,
});

test("cycles and self-parentage are issues; a plain chain is savable", () => {
  assert.deepEqual(organizationIssues({ child: "parent", parent: "root" }), []);
  const cycle = organizationIssues({ a: "b", b: "a" });
  assert.ok(cycle.some((issue) => issue.kind === "cycle"));
  const self = organizationIssues({ solo: "solo" });
  assert.ok(self.some((issue) => issue.kind === "self-parent"));
});

test("a dangling parent is legal state, expressed grey, never an issue", () => {
  const org = { parents: { child: "parent", orphan: "gone" } };
  const byId = agentsById([agent("child"), agent("parent"), agent("orphan")]);
  assert.deepEqual(organizationIssues(org.parents), []);
  assert.equal(hasDanglingParent(org, byId, "child"), false);
  assert.equal(hasDanglingParent(org, byId, "orphan"), true);
  assert.equal(hasDanglingParent(org, byId, "parent"), false);
  // Clearing the dangling entry (moving the agent away) re-links nothing and
  // leaves every other entry untouched.
  const moved = withParentChoice(org.parents, "orphan", "");
  assert.deepEqual(moved, { child: "parent" });
  assert.equal(hasDanglingParent({ parents: moved }, byId, "orphan"), false);
});

test("withParentChoice sets and clears one child only, without cascade", () => {
  const parents = { leaf: "mid", mid: "root" };
  const reparented = withParentChoice(parents, "leaf", "other");
  assert.deepEqual(reparented, { leaf: "other", mid: "root" });
  assert.deepEqual(parents, { leaf: "mid", mid: "root" }); // input untouched
  assert.deepEqual(withParentChoice(parents, "mid", ""), { leaf: "mid" });
});

test("parent choices exclude only the child itself, cycles stay offered", () => {
  const rows = [agent("a"), agent("b"), agent("c")];
  assert.deepEqual(
    parentChoicesFor(rows, "a").map((row) => row.id),
    ["b", "c"],
  );
});

test("a disabled intermediate blocks delegation reach but not direct start", () => {
  const org = { parents: { leaf: "mid", mid: "root" } };
  const catalog = [agent("root"), agent("mid", { enabled: false }), agent("leaf")];
  const availableIds = availableAgents({ agents: catalog }).map((row) => row.id);
  assert.equal(canReachInView(org, availableIds, "root", "leaf"), false);
  assert.equal(canReachInView(org, availableIds, "root", "mid"), false);
  // The descendant is still directly startable by the user.
  assert.ok(availableIds.includes("leaf"));
  assert.equal(isAvailableAgent(agentsById(catalog), "leaf"), true);
  assert.equal(isAvailableAgent(agentsById(catalog), "mid"), false);
  // Re-enabling the intermediate restores reach with no map rewrite.
  const restored = catalog.map((row) => (row.id === "mid" ? { ...row, enabled: true } : row));
  const restoredIds = availableAgents({ agents: restored }).map((row) => row.id);
  assert.equal(canReachInView(org, restoredIds, "root", "leaf"), true);
});

test("a project-disabled parent greys the child row without changing the map", () => {
  const org = { parents: { child: "parent" } };
  const byId = agentsById([agent("child"), agent("parent", { enabled: false })]);
  assert.equal(hasDanglingParent(org, byId, "child"), true);
  assert.deepEqual(org.parents, { child: "parent" });
});
