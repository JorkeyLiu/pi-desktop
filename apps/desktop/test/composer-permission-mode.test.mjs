import { readComposerModule } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const pickerSource = await readComposerModule("ComposerPermissionPicker.tsx");

test("permission menu presents only effective selectable modes", () => {
  assert.match(pickerSource, /\["ask", "accept-edits", "auto"\] as const/);
  assert.match(pickerSource, /aria-checked=\{composerPermissionMode === candidate\}/);
  assert.match(pickerSource, /\{t\(PERMISSION_MODE_I18N_KEYS\[candidate\]\)\}/);
  assert.doesNotMatch(pickerSource, /permissionInherit/);
  assert.doesNotMatch(pickerSource, /\["inherit",/);
});

test("permission picker stays independent of the selected agent", () => {
  // No Plan/Goal operating mode remains: selecting an agent never forces or
  // locks the permission mode, so the picker has no mode prop and no
  // mode-based gating — only the shared blocked state disables it.
  assert.doesNotMatch(pickerSource, /mode === "(goal|plan)"/);
  assert.doesNotMatch(pickerSource, /"(goal|plan)" \?/);
  assert.doesNotMatch(pickerSource, /\bmode\b.*[Pp]lan|[Pp]lan.*\bmode\b/);
  assert.match(pickerSource, /disabled=\{controlsBlocked\}/);
});

test("the permission chip carries a fixed Shield leading icon", () => {
  assert.match(pickerSource, /IconShield/);
  assert.match(pickerSource, /<IconShield size=\{14\}/);
  assert.doesNotMatch(pickerSource, /IconBot/);
  assert.doesNotMatch(pickerSource, /IconUser/);
  assert.equal(pickerSource.match(/IconShield/g)?.length, 2);
});
