/**
 * Coverage for the unified agent output cap.
 *
 * Every agent definition may carry its own response cap (`maxTokens`):
 * absent means "follow the model", `0`/cleared in the editor writes an
 * explicit null clear. The cap has to survive the whole path — editor
 * draft, write input, host document frontmatter, parsed definition, built
 * model — and every step of that path is a separate file, so the wiring is
 * asserted where it lives.
 *
 * These tests scan the sources instead of mounting React, because the
 * editor needs a renderer harness that desktop unit tests deliberately
 * avoid.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readSharedTypesSource } from "./helpers/source-contracts.mjs";

const editorSource = await readFile(
  new URL("../src/components/settings/AgentEditorSheet.tsx", import.meta.url),
  "utf8",
);
const draftSource = await readFile(
  new URL("../src/components/settings/agent-draft.ts", import.meta.url),
  "utf8",
);
const pageSource = await readFile(
  new URL("../src/components/settings/AgentAgentsPage.tsx", import.meta.url),
  "utf8",
);
const sharedParse = await readFile(
  new URL("../../../packages/shared/src/agent-definition-parse.ts", import.meta.url),
  "utf8",
);
const sharedTools = await readFile(
  new URL("../../../packages/shared/src/agent-tools.ts", import.meta.url),
  "utf8",
);
const sharedTypes = await readSharedTypesSource();
const sharedAgentTypes = await readFile(
  new URL("../../../packages/shared/src/agent-definition-types.ts", import.meta.url),
  "utf8",
);
const runtimeSource = await readFile(
  new URL("../../../packages/agent-runtime/src/subagent.ts", import.meta.url),
  "utf8",
);
const bindingSource = await readFile(
  new URL("../../../packages/agent-runtime/src/subagent-model-binding.ts", import.meta.url),
  "utf8",
);
const rootRuntimeSource = await readFile(
  new URL("../../../packages/agent-runtime/src/runtime.ts", import.meta.url),
  "utf8",
);
const hostDocument = await readFile(
  new URL("../../../crates/host-core/src/agents/document.rs", import.meta.url),
  "utf8",
);
const hostScan = await readFile(
  new URL("../../../crates/host-core/src/agents/scan.rs", import.meta.url),
  "utf8",
);

test("the definition declares the cap and keeps it optional", () => {
  assert.match(sharedTypes, /maxTokens\?: number;/);
  assert.match(sharedTools, /MAX_AGENT_MAX_TOKENS = 200_000;/);
  assert.match(sharedTools, /MIN_AGENT_MAX_TOKENS = 1;/);
  // Absent means "follow the model", so the parser must be able to return
  // nothing at all rather than substituting a default cap.
  assert.match(sharedParse, /function parseMaxTokens\(/);
  assert.match(sharedParse, /const maxTokens = parseMaxTokens\(/);
  assert.match(sharedParse, /\.\.\.\(maxTokens !== undefined \? \{ maxTokens \} : \{\}\),/);
});

test("the record and its input expose the cap to the settings API", () => {
  assert.match(sharedTypes, /maxTokens\?: number;/);
  assert.match(sharedAgentTypes, /maxTokens\?: number \| null;/);
});

test("host-core parses, clamps, renders and clears the cap", () => {
  assert.match(hostScan, /\(1\.\.=200_000\)\.contains\(&parsed\)/);
  assert.match(hostScan, /parsed > 200_000 => Some\(200_000\)/);
  assert.match(hostDocument, /"maxtokens" => match &edit\.max_tokens/);
  assert.match(hostDocument, /output\.push_str\(&format!\("maxTokens: \{cap\}\\n"\)\);/);
  // `Some(None)` drops the line: that is what lets Settings clear the cap again.
  assert.match(hostDocument, /Some\(None\) => \{\}/);
});

test("the editor draft round-trips the cap through create, edit and save", () => {
  assert.match(draftSource, /maxTokens: agent\.maxTokens \?\? 0,/);
  assert.match(draftSource, /maxTokens: draft\.maxTokens > 0 \? draft\.maxTokens : null,/);
  assert.match(
    editorSource,
    /maxTokens: Number\.parseInt\(event\.target\.value, 10\) \|\| 0/,
  );
  assert.match(editorSource, /"extensions\.subagents\.errorMaxTokens"/);
  // The draft value is what the settings API receives, via the write input.
  assert.match(pageSource, /const fields = agentWriteInput\(draft\);/);
});

test("the cap is edited in the Advanced area, ahead of the scope field", () => {
  // The Advanced disclosure owns the output limit: the field must sit after
  // the disclosure body opens and before the scope group that follows it.
  assert.match(
    editorSource,
    /id="agent-sheet-advanced"[\s\S]*?extensions\.subagents\.maxTokens"\)/,
  );
  assert.match(
    editorSource,
    /extensions\.subagents\.maxTokens"\)[\s\S]*?t\("primaryAgent\.scope"\)/,
  );
  assert.match(editorSource, /max=\{MAX_AGENT_MAX_TOKENS\}/);
  assert.match(
    editorSource,
    /placeholder=\{t\("extensions\.subagents\.maxTokensDefault"\)\}/,
  );
  // Cleared means "follow the model", so the input shows nothing rather than 0.
  assert.match(
    editorSource,
    /value=\{draft\.maxTokens > 0 \? String\(draft\.maxTokens\) : ""\}/,
  );
});

test("the runtime overrides the built model instead of replacing it", () => {
  assert.match(runtimeSource, /maxTokens: this\.opts\.definition\.maxTokens/);
  assert.match(
    bindingSource,
    /const builtModel = buildProviderModel\(opts\.provider\);/,
  );
  // The cap is layered by one shared helper: it spreads the built model and
  // overrides only `maxTokens`, returning the built model untouched when the
  // definition declares no cap.
  assert.match(
    bindingSource,
    /export function applyDefinitionMaxTokens<T extends \{ maxTokens: number \}>[\s\S]*?return maxTokens !== undefined \? \{ \.\.\.model, maxTokens \} : model;/,
  );
  assert.match(bindingSource, /applyDefinitionMaxTokens\(builtModel, opts\.maxTokens\)/);
  // Both root model builds — construction and the steered rebinding — go
  // through the same helper instead of inlining the override.
  assert.equal(
    rootRuntimeSource.match(
      /applyDefinitionMaxTokens\(buildProviderModel\(this\.provider\), this\.agentDefinition\.maxTokens\)/g,
    )?.length,
    2,
  );
  assert.match(
    rootRuntimeSource,
    /const model = applyDefinitionMaxTokens\(buildProviderModel\(this\.provider\), this\.agentDefinition\.maxTokens\);\s+this\.model = model;/,
  );
  assert.match(
    rootRuntimeSource,
    /this\.model = applyDefinitionMaxTokens\(buildProviderModel\(this\.provider\), this\.agentDefinition\.maxTokens\);/,
  );
  // The provider registry and the omit-thinking path both read `model`, so a
  // cap that bypassed it would silently not apply to the request.
  assert.match(bindingSource, /createProviderModels\(opts\.provider, model\)/);
});

test("every locale ships the output-cap copy", async () => {
  const locales = ["en", "zh-CN"];
  for (const locale of locales) {
    const catalog = await readFile(
      new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url),
      "utf8",
    );
    for (const key of [
      "maxTokens",
      "maxTokensHint",
      "maxTokensDefault",
      "errorMaxTokens",
    ]) {
      assert.match(catalog, new RegExp(`"?${key}"?:`), `${locale} is missing ${key}`);
    }
    // The hint interpolates the ceiling; a dropped placeholder would render a
    // literal `{{max}}` in the editor.
    assert.match(
      catalog,
      /"?maxTokensHint"?:[^\n]*\{\{max\}\}/,
      `${locale} lost the {{max}} placeholder`,
    );
  }
});
