/**
 * Source-contract tests for the Subagent editor helpers: a new delegate
 * starts blank or from the one general template, whose fields derive from
 * the shipped builtin in `@pi-desktop/shared` (no role templates), and the
 * inherit tool grant round-trips through the draft helpers.
 *
 * We test against the source strings so this stays a source-contract test
 * (no React, no Node imports of the .tsx file).
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const editorSource = await readFile(
  new URL("../src/components/settings/SubagentEditorSheet.tsx", import.meta.url),
  "utf8",
);
const presetSource = await readFile(
  new URL("../../../packages/shared/src/subagent-presets.ts", import.meta.url),
  "utf8",
);

test("resetSubagentTemplate clears the template fields without dropping model choices", () => {
  const m = editorSource.match(
    /export function resetSubagentTemplate\([\s\S]+?\n\}/,
  );
  assert.ok(m, "resetSubagentTemplate not found");
  const fn = m[0];
  assert.match(fn, /name: ""/);
  assert.match(fn, /description: ""/);
  assert.match(fn, /tools: \[\.\.\.DEFAULT_SUBAGENT_TOOLS\]/);
  assert.match(fn, /body: ""/);
  assert.doesNotMatch(fn, /model:/);
  assert.doesNotMatch(fn, /thinkingLevel:/);
  assert.doesNotMatch(fn, /scope:/);
  assert.match(editorSource, /setDraft\(resetSubagentTemplate\(draft\)\)/);
});

test("the general template applies the shared builtin fields without pinning model or thinking", () => {
  const m = editorSource.match(
    /export function applyGeneralSubagentTemplate\([\s\S]+?\n\}/,
  );
  assert.ok(m, "applyGeneralSubagentTemplate not found");
  assert.match(m[0], /fallbackBuiltinDefinitions\(\)\[0\]/);
  assert.match(m[0], /draftFromDefinition\(definition\)/);
  assert.match(m[0], /inheritTools: template\.inheritTools/);
  assert.match(m[0], /body: template\.body/);
  assert.doesNotMatch(m[0], /model:/);
  assert.doesNotMatch(m[0], /thinkingLevel:/);
  assert.match(editorSource, /setDraft\(applyGeneralSubagentTemplate\(draft\)\)/);
});

test("the editor offers no role templates to apply", () => {
  assert.doesNotMatch(editorSource, /applySubagentPreset/);
  assert.doesNotMatch(editorSource, /SUBAGENT_PRESETS/);
  assert.doesNotMatch(editorSource, /findSubagentPreset/);
  for (const role of ["explorer", "code-reviewer", "test-runner", "fixer", "ui-designer"]) {
    assert.doesNotMatch(editorSource, new RegExp(`"${role}"`), `editor still names ${role}`);
  }
});

test("the shared builtin is the single general delegate inheriting session tools", () => {
  assert.match(presetSource, /BUILTIN_SUBAGENT_NAME = "general"/);
  assert.match(presetSource, /name: general/);
  assert.match(presetSource, /tools: inherit/);
  // No model or thinking pin: it follows the parent session.
  assert.doesNotMatch(presetSource, /^model:/m);
  assert.doesNotMatch(presetSource, /thinkingLevel:/);
  for (const role of ["explorer", "code-reviewer", "test-runner", "fixer", "ui-designer"]) {
    assert.doesNotMatch(presetSource, new RegExp(`name: ${role}`), `builtin still ships ${role}`);
  }
});

test("the removed turn cap leaves no trace in the editor or the builtin document", () => {
  // ADR 0253 removed the delegate turn limit: neither source may name it.
  assert.doesNotMatch(presetSource, /maxTurns/);
  assert.doesNotMatch(editorSource, /maxTurns/);
});

test("inherit grant helpers keep the inherit token out of the checkbox list", () => {
  assert.match(editorSource, /export function splitSubagentToolGrant/);
  assert.match(editorSource, /export function mergeSubagentToolGrant/);
  assert.match(editorSource, /inheritTools: grant\.inheritTools/);
  assert.match(editorSource, /SUBAGENT_INHERIT_TOKEN/);
});
