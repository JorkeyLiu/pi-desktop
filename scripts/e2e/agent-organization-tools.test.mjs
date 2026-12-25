// Regression contract for the agent editor tool picker (AgentEditorSheet).
// The sheet renders each ordinary tool as a <label class="ext-tool-opt">
// wrapping a real checkbox + <code>ToolName</code> (09943d74c replaced the
// aria-pressed CheckboxGroup buttons). The driver must resolve that exact
// label by its <code> text and read the checkbox's checked state — never
// a button/aria-pressed guess and never a substring match, so "Read"
// can only ever mean the Read tool grant. Pure: no Electron, no DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { organizationParentLabelScript, toolOptionExpression } from "./agent-organization-ui.mjs";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

test("tool option expression targets the production label+checkbox shape exactly", () => {
  const expr = toolOptionExpression("Read");
  assert.match(expr, /label\.ext-tool-opt/);
  assert.match(expr, /querySelector\("code"\)/);
  assert.match(expr, /=== "Read"/);
  assert.match(expr, /input\[type="checkbox"\]/);
  assert.match(expr, /\.checked === true/);
  assert.match(expr, /agent-tools-field/);
  assert.match(expr, /__orgInfo\(el\)/);
  assert.doesNotMatch(expr, /ariaPressed/);
  assert.doesNotMatch(expr, /startsWith|includes\(/);
});

test("tool option expression is exact per tool (ReadParentConversation never collapses to Read)", () => {
  assert.match(toolOptionExpression("ReadParentConversation"), /=== "ReadParentConversation"/);
  assert.match(toolOptionExpression("Grep"), /=== "Grep"/);
});

test("production sheet renders the contract the driver resolves", () => {
  const sheet = read("apps/desktop/src/components/settings/AgentEditorSheet.tsx");
  assert.match(sheet, /"ext-tool-opt"/);
  assert.match(sheet, /<code>\{option\.label\}<\/code>/);
  assert.match(sheet, /type="checkbox"/);
  assert.match(sheet, /checked=\{checked\}/);
  assert.match(sheet, /data-testid="agent-tools-field"/);
});

test("driver ordinary tool list matches the production offered set", () => {
  const draft = read("apps/desktop/src/components/settings/agent-draft.ts");
  const offered = [...draft.matchAll(/"([A-Za-z]+)",/g)]
    .map((m) => m[1])
    .filter((name) => ["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"].includes(name));
  assert.deepEqual([...new Set(offered)], ["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"]);
  const ui = read("scripts/e2e/agent-organization-ui.mjs");
  const fn = ui.slice(ui.indexOf("async function setToolsViaUi"), ui.indexOf("async function setScopeGlobal"));
  assert.match(fn, /\["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"\]/);
  // No legacy button/aria-pressed tool toggling remains in the tool setter.
  assert.doesNotMatch(fn, /ariaPressed/);
  assert.doesNotMatch(fn, /\{ text: tool \}/);
});

test("organization parent is read from tree nesting, not the removed per-row dropdown", () => {
  const script = organizationParentLabelScript("hv-worker");
  assert.match(script, /agent-org-node-hv-worker/);
  assert.match(script, /agent-org-ft-children/);
  assert.match(script, /agent-org-ft-name/);
  assert.match(script, /"No parent \(root\)"/);
  assert.doesNotMatch(script, /agent-org-parent-/);
});

test("production organization tree edits parents only by drag / detach", () => {
  const tree = read("apps/desktop/src/components/settings/AgentOrganizationTree.tsx");
  assert.match(tree, /agent-org-node-\$\{agent\.id\}/);
  assert.match(tree, /draggable=\{!disabled\}/);
  assert.match(tree, /onDragStart=/);
  assert.match(tree, /onDrop=/);
  assert.match(tree, /agent-org-ft-detach/);
  assert.match(tree, /canDropAgentOn/);
  const ui = read("scripts/e2e/agent-organization-ui.mjs");
  assert.doesNotMatch(ui, /agent-org-parent-/);
  assert.match(ui, /driver\.realDrag\(/);
  const harness = read("scripts/e2e/taskflow-harness.mjs");
  assert.match(harness, /async function realDrag\(x1, y1, x2, y2\)/);
  assert.match(harness, /"Input\.dispatchMouseEvent", \{ type: "mousePressed"/);
});
