/**
 * UI-side coverage after the unified agent editor, migrated from the
 * retired shared preset catalog (`subagent-presets.ts`, deleted):
 *
 *  - The unified editor has no starting-point row, no preset chips and no
 *    inherit grant: a new agent starts blank (`emptyAgentDraft`) and tool
 *    selection is the explicit `"*"` | list | `[]` choice.
 *  - The shared builtin catalog (`agent-launch.ts`) ships only `default`
 *    and `general`, with `general` under `default` in the shipped
 *    organization; its runtime behavior is executed here, not just scanned.
 *  - A builtin row can be copied into a new user definition ("Copy as
 *    mine"), gated off once a user definition covers the same id.
 *  - The model field is a picker over the configured providers' models,
 *    preserving an existing orphan pin.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const editorSource = await read("../src/components/settings/AgentEditorSheet.tsx");
const draftSource = await read("../src/components/settings/agent-draft.ts");
const pageSource = await read("../src/components/settings/AgentAgentsPage.tsx");
const launchSource = await read("../../../packages/shared/src/agent-launch.ts");
const definitionSource = await read("../../../packages/shared/src/agent-definition.ts");
const sharedTestSource = await read("../../../packages/shared/src/agent-definition.test.ts");
const sharedIndex = await read("../../../packages/shared/src/index.ts");

const { BUILTIN_AGENT_ORGANIZATION, builtinAgentDefinitions } = await import(
  "../../../packages/shared/src/agent-launch.ts"
);

test("the shared index re-exports the builtin catalog through agent-definition", () => {
  assert.match(sharedIndex, /export \* from "\.\/agent-definition\.js"/);
  assert.match(definitionSource, /export \* from "\.\/agent-launch\.js"/);
});

test("the shared catalog ships only default and general, general under default", () => {
  const builtins = builtinAgentDefinitions();
  assert.deepEqual(builtins.map((a) => a.id), ["default", "general"]);
  assert.deepEqual(BUILTIN_AGENT_ORGANIZATION, { parents: { general: "default" } });
  const general = builtins.find((a) => a.id === "general");
  assert.equal(general.tools, "*");
  assert.equal(general.scope, "builtin");
  for (const id of ["explorer", "code-reviewer", "test-runner", "fixer", "ui-designer"]) {
    assert.ok(!builtins.some((a) => a.id === id), `role builtin ${id} must be gone`);
    assert.doesNotMatch(launchSource, new RegExp(`id: ${id}`), `role builtin ${id} must be gone`);
  }
});

test("the builtin catalog has unit-test coverage in shared", () => {
  assert.match(sharedTestSource, /describe\("builtins and launch resolution"/);
  assert.match(sharedTestSource, /\["default", "general"\]/);
});

test("the unified editor offers no starting-point templates", () => {
  assert.doesNotMatch(editorSource, /PresetPicker|presetBlank|presetGeneral/);
  assert.doesNotMatch(editorSource, /applyGeneralSubagentTemplate|resetSubagentTemplate/);
  assert.doesNotMatch(editorSource, /initialPresetId|draftFromDefinition/);
  assert.match(draftSource, /export function emptyAgentDraft/);
});

test("a builtin row can be copied as mine until a user definition covers its id", () => {
  const builtinRow = pageSource.slice(
    pageSource.indexOf("const renderBuiltin"),
    pageSource.indexOf("const addButton"),
  );
  assert.notEqual(builtinRow, "", "builtin row renderer should be present");
  assert.match(builtinRow, /<IconCopy size=\{15\} \/>/);
  assert.match(builtinRow, /agent-copy-\$\{agent\.id\}/);
  assert.match(builtinRow, /extensions\.subagents\.copy/);
  assert.match(builtinRow, /!ownedIds\.has\(agent\.id\)/);
  assert.match(pageSource, /const copyBuiltin = \(agent: AgentDefinition\)/);
  assert.match(pageSource, /\.\.\.draftFromAgent\(agent\)/);
  assert.match(pageSource, /id: "",/);
  assert.match(pageSource, /const ownedIds = useMemo\(/);
});

test("the model picker uses the configured provider catalog and keeps orphan pins", async () => {
  const pickerSource = await read("../src/components/settings/SubagentModelPicker.tsx");
  assert.match(editorSource, /subagentModelChoices\(providers\)/);
  assert.match(editorSource, /groupSubagentModelChoices\(modelChoices\)/);
  assert.match(editorSource, /subagentModelOrphanPin\(draft\.model, modelChoices\)/);
  assert.match(editorSource, /orphanPin=\{orphanModel\}/);
  assert.match(pickerSource, /orphanPin/);
  // No hand-typed model id path in the unified editor.
  assert.doesNotMatch(editorSource, /CUSTOM_SUBAGENT_MODEL_VALUE|modelPickCustom/);
});

test("the removed turn cap leaves no trace in the editor or the builtin catalog", () => {
  assert.doesNotMatch(editorSource, /maxTurns/);
  assert.doesNotMatch(launchSource, /maxTurns/);
});
