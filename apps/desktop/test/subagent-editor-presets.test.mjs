/**
 * UI-side coverage for the Subagent editor:
 *
 *  - The create sheet's starting-point row offers blank start plus the one
 *    general template — no role template chips. The general template's
 *    fields are generated from the shared builtin document, not re-typed
 *    in the editor.
 *  - Copy as mine pre-fills a create draft from a catalog definition,
 *    inherit grant included.
 *  - The model field is a picker over the configured, runnable providers'
 *    model bindings.
 *
 * These tests scan the source files rather than mount React, so they verify
 * the wiring without dragging in a renderer harness.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const editorSource = await readFile(
  new URL("../src/components/settings/SubagentEditorSheet.tsx", import.meta.url),
  "utf8",
);
const sharedPresets = await readFile(
  new URL("../../../packages/shared/src/subagent-presets.ts", import.meta.url),
  "utf8",
);
const sharedPresetsTest = await readFile(
  new URL("../../../packages/shared/src/subagent-presets.test.ts", import.meta.url),
  "utf8",
);
const sharedIndex = await readFile(
  new URL("../../../packages/shared/src/index.ts", import.meta.url),
  "utf8",
);
const extensionsCss = await readFile(
  new URL("../src/styles/extensions.css", import.meta.url),
  "utf8",
);

test("the editor imports the shared builtin identity, not a preset catalog", () => {
  assert.match(editorSource, /from "@pi-desktop\/shared"/);
  assert.match(editorSource, /BUILTIN_SUBAGENT_NAME/);
  assert.doesNotMatch(editorSource, /SUBAGENT_PRESETS/);
});

test("the shared index re-exports the preset catalog", () => {
  assert.match(sharedIndex, /export \* from "\.\/subagent-presets\.js"/);
});

test("the shared catalog ships only the one general builtin", () => {
  assert.match(sharedPresets, /BUILTIN_SUBAGENT_NAME = "general"/);
  assert.match(sharedPresets, /name: general/);
  assert.match(sharedPresets, /tools: inherit/);
  for (const id of ["explorer", "code-reviewer", "test-runner", "fixer", "ui-designer"]) {
    assert.doesNotMatch(sharedPresets, new RegExp(`name: ${id}`), `role builtin ${id} must be gone`);
    assert.doesNotMatch(sharedPresets, new RegExp(`id: "${id}"`), `role preset ${id} must be gone`);
  }
});

test("the preset catalog has unit-test coverage", () => {
  // The tests under `subagent-presets.test.ts` lock down the public surface
  // (preset ids, non-empty tools/body, and no invented turn cap). Asserting the
  // file exists here guards against accidental deletion of those tests when
  // the catalog grows.
  assert.match(sharedPresetsTest, /describe\("BUILTIN_SUBAGENT_DOCUMENT"/);
  assert.match(sharedPresetsTest, /describe\("fallbackBuiltinDefinitions"/);
  assert.match(sharedPresetsTest, /tools: inherit/);
});

test("the editor renders the starting-point row for new subagents only", () => {
  assert.match(editorSource, /function PresetPicker/);
  assert.match(editorSource, /\{!editing \? \(/);
  assert.match(editorSource, /<PresetPicker onSelectBlank=\{startBlank\} onSelectGeneral=\{startGeneral\} \/>/);
  // Blank plus the one general template: no role chips are rendered.
  assert.match(editorSource, /extensions\.subagents\.presetBlank/);
  assert.match(editorSource, /extensions\.subagents\.presetGeneralName/);
  assert.match(editorSource, /extensions\.subagents\.presetGeneralDesc/);
  assert.doesNotMatch(editorSource, /presetExplorerName|presetReviewerName|presetTestRunnerName|presetFixerName|presetUiDesignerName/);
});

test("the general template derives its fields from the shared builtin document", () => {
  // Single source of truth: apply goes through fallbackBuiltinDefinitions
  // (parsed BUILTIN_SUBAGENT_DOCUMENT) and draftFromDefinition, the same
  // path Copy as mine uses — no template copy lives in the editor.
  const m = editorSource.match(/export function applyGeneralSubagentTemplate\([\s\S]+?\n\}/);
  assert.ok(m, "applyGeneralSubagentTemplate not found");
  assert.match(m[0], /fallbackBuiltinDefinitions\(\)\[0\]/);
  assert.match(m[0], /draftFromDefinition\(definition\)/);
  for (const field of ["name", "description", "tools", "inheritTools", "body"]) {
    assert.match(m[0], new RegExp(`${field}: template\\.${field}`), `template ${field} must come from the definition`);
  }
  // Applying preserves the draft's model/thinking/scope choices; the
  // template itself pins none of them.
  for (const preserved of ["model", "thinkingLevel", "fallbackModels", "scope"]) {
    assert.doesNotMatch(m[0], new RegExp(`^\\s*${preserved}:`, "m"), `apply must not set ${preserved}`);
  }
  assert.match(editorSource, /setDraft\(applyGeneralSubagentTemplate\(draft\)\)/);
  assert.match(editorSource, /fallbackBuiltinDefinitions,/);
});

test("starting blank resets the template fields and drops model choices never", () => {
  assert.doesNotMatch(editorSource, /function applySubagentPreset\(/);
  assert.doesNotMatch(editorSource, /preset\.tools/);
  assert.match(editorSource, /export function resetSubagentTemplate\(/);
  assert.match(editorSource, /setDraft\(resetSubagentTemplate\(draft\)\)/);
});

test("the editor can prefill a create draft from a catalog definition (Copy as mine)", () => {
  assert.match(editorSource, /export function draftFromDefinition\(/);
  assert.match(editorSource, /body: definition\.prompt/);
  assert.match(editorSource, /BUILTIN_SUBAGENT_NAME \? "General" : definition\.name/);
  // The inherit grant of the copied builtin survives into the draft.
  assert.match(editorSource, /inheritTools: grant\.inheritTools/);
  assert.doesNotMatch(editorSource, /initialPresetId/);
});

test("the model picker uses the configured provider catalog", () => {
  // The picker uses the shared provider catalog and preserves an existing
  // orphan pin instead of silently changing it to session inheritance.
  assert.match(editorSource, /subagentModelChoices\(providers\)/);
  assert.match(editorSource, /groupSubagentModelChoices\(modelChoices\)/);
  assert.match(editorSource, /subagentModelOrphanPin\(draft\.model, modelChoices\)/);
});

test("the model picker keeps existing pins visible", async () => {
  // A model that is no longer configured remains selectable as an orphan row,
  // so editing a definition does not silently clear its model pin. The option
  // list moved into the picker component, so the orphan row is asserted there.
  const pickerSource = await readFile(
    new URL("../src/components/settings/SubagentModelPicker.tsx", import.meta.url),
    "utf8",
  );
  assert.match(editorSource, /subagentModelOrphanPin/);
  assert.match(editorSource, /orphanPin=\{orphanModel\}/);
  assert.match(pickerSource, /orphanPin/);
});

test("the model picker offers every configured provider model, with no free-text path", () => {
  // The picker is the only way to set a model: every option comes from the
  // configured provider catalog, so a saved pin is always resolvable.
  assert.match(editorSource, /subagentModelChoices\(providers\)/);
  assert.match(editorSource, /groupSubagentModelChoices\(modelChoices\)/);
  assert.match(editorSource, /subagentModelOrphanPin\(draft\.model, modelChoices\)/);
  assert.doesNotMatch(editorSource, /CUSTOM_SUBAGENT_MODEL_VALUE/);
  assert.doesNotMatch(editorSource, /modelPickCustom/);
});

test("the editor styles ship with the picker", () => {
  assert.match(extensionsCss, /\.ext-preset-pick/);
  assert.match(extensionsCss, /\.ext-preset-chip/);
  assert.match(extensionsCss, /\.ext-preset-chip\.is-selected/);
  assert.match(extensionsCss, /\.ext-preset-desc/);
  assert.match(extensionsCss, /\.ext-sheet-advanced-toggle/);
  assert.match(extensionsCss, /\.ext-sheet \.field-input,[\s\S]*?background: var\(--ds-tile\)/);
  assert.match(extensionsCss, /\.ext-sheet \.field-input:focus,[\s\S]*?box-shadow: 0 0 0 2px/);
  assert.match(extensionsCss, /\.ext-sheet \.ext-skill-body[\s\S]*?min-height: 166px/);
  assert.doesNotMatch(extensionsCss, /minmax\(220px/);
});

test("the builtin display name resolves through an explicit catalog key", () => {
  // Settings localizes the builtin's human name (`General`) through a map
  // keyed by its handle; the handle itself is never turned into a key.
  assert.match(editorSource, /export const BUILTIN_SUBAGENT_NAME_KEYS/);
  assert.match(editorSource, /\[BUILTIN_SUBAGENT_NAME\]: "presetGeneralName"/);
  assert.match(editorSource, /export function builtinSubagentNameKey\(/);
  assert.doesNotMatch(editorSource, /capitalize\(/);
});

test("the English catalog ships the builtin name, blank-start, and general-template copy only", async () => {
  const enCatalog = await readFile(
    new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
    "utf8",
  );
  for (const key of ["presetGeneralName", "presetGeneralDesc", "presetBlank", "presetBlankDesc"]) {
    assert.match(enCatalog, new RegExp(`${key}:`), `missing ${key}`);
  }
  // The description field is a neutral summary, not dispatch guidance.
  assert.doesNotMatch(enCatalog, /"When to delegate to it"/);
  assert.doesNotMatch(enCatalog, /Use when a change needs a second read/);
  for (const key of [
    "presetExplorerName",
    "presetReviewerName",
    "presetTestRunnerName",
    "presetFixerName",
    "presetUiDesignerName",
  ]) {
    assert.doesNotMatch(enCatalog, new RegExp(`${key}:`), `role copy ${key} must be gone`);
  }
});

test("the create sheet is a compact chip row with an Advanced disclosure", () => {
  // The preset blurb travels as the help mark's label, so the row of chips
  // stays one line high.
  assert.match(editorSource, /extensions\.subagents\.presetBlankDesc/);
  assert.match(editorSource, /extensions\.subagents\.presetGeneralDesc/);
  assert.match(editorSource, /function AdvancedFields/);
  assert.match(editorSource, /useState\(!!editing\)/);
  assert.doesNotMatch(editorSource, /extensions\.subagents\.presetApply/);
  assert.doesNotMatch(editorSource, /extensions\.subagents\.sheetSubtitle/);
  assert.match(editorSource, /id="subagent-sheet-error" className="ext-sheet-error" role="alert"/);
});

test("the removed turn cap leaves no trace in the editor or the preset catalog", () => {
  // ADR 0253 removed the delegate turn limit: neither source may still name it.
  assert.doesNotMatch(editorSource, /maxTurns/);
  assert.doesNotMatch(sharedPresets, /maxTurns/);
});
