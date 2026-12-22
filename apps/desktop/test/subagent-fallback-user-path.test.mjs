/**
 * Source contract for the unified agent editor's fallback-model field.
 * The old SubagentEditorSheet harness this file used to drive is deleted;
 * the field now lives in AgentEditorSheet, reusing SubagentFallbackModels
 * and carrying draft.fallbackModels through agentWriteInput.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const editor = readFileSync(
  new URL("../src/components/settings/AgentEditorSheet.tsx", import.meta.url),
  "utf8",
);
const draft = readFileSync(
  new URL("../src/components/settings/agent-draft.ts", import.meta.url),
  "utf8",
);

test("the unified editor embeds the shared fallback-models control", () => {
  assert.match(editor, /SubagentFallbackModels/);
  assert.match(editor, /data-testid="agent-fallback-models-field"/);
  assert.match(editor, /values=\{draft\.fallbackModels\}/);
  assert.match(editor, /onChange=\{\(fallbackModels\) => update\(\{ \.\.\.draft, fallbackModels \}\)\}/);
});

test("draft load and write round-trip fallbackModels", () => {
  assert.match(draft, /fallbackModels: \(agent\.fallbackModels \?\? \[\]\)\.map\(/);
  assert.match(draft, /const fallbackModels = draft\.fallbackModels/);
  assert.match(draft, /fallbackModels,/);
});
