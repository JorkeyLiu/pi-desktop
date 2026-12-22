/**
 * Unified agent editor helpers, migrated from the retired subagent preset
 * catalog (`packages/shared/src/subagent-presets.ts`, deleted):
 *
 *  - No starting-point templates and no inherit grant remain: a new agent
 *    starts from the blank unified draft, and tools are the explicit
 *    `"*"` | list | `[]` choice (verified by executing agent-draft).
 *  - The shipped builtins are the shared `default`/`general` definitions
 *    from `agent-launch.ts`, with `general` carrying every ordinary tool
 *    (`tools: "*"`) and no model/thinking pin of its own.
 *
 * Runtime round-trips execute the real draft module; source contracts pin
 * the editor/page wiring and the shared builtin document.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const editorSource = await readFile(
  new URL("../src/components/settings/AgentEditorSheet.tsx", import.meta.url),
  "utf8",
);
const draftSource = await readFile(
  new URL("../src/components/settings/agent-draft.ts", import.meta.url),
  "utf8",
);
const launchSource = await readFile(
  new URL("../../../packages/shared/src/agent-launch.ts", import.meta.url),
  "utf8",
);

const { agentWriteInput, draftFromAgent, emptyAgentDraft } = await import(
  "../src/components/settings/agent-draft.ts"
);
const { builtinAgentDefinitions } = await import(
  "../../../packages/shared/src/agent-launch.ts"
);

const definition = (over = {}) => ({
  id: "reasoner",
  name: "Reasoner",
  description: "Thinks carefully",
  prompt: "You are a careful reasoner.",
  tools: "*",
  scope: "global",
  ...over,
});

test("the unified editor has no starting-point templates or inherit grant", () => {
  for (const gone of [
    /resetSubagentTemplate/,
    /applyGeneralSubagentTemplate/,
    /applySubagentPreset/,
    /SUBAGENT_PRESETS/,
    /splitSubagentToolGrant/,
    /mergeSubagentToolGrant/,
    /SUBAGENT_INHERIT_TOKEN/,
    /inheritTools/,
    /canDelegate/,
    /maxTurns/,
  ]) {
    assert.doesNotMatch(editorSource, gone, `editor still names ${gone}`);
    assert.doesNotMatch(draftSource, gone, `draft still names ${gone}`);
  }
});

test("the editor offers the three explicit tool choices", () => {
  assert.match(editorSource, /data-testid="agent-tools-field"/);
  assert.match(editorSource, /agent\.toolsAll/);
  assert.match(editorSource, /agent\.toolsExplicit/);
  assert.match(editorSource, /agent\.toolsNone/);
});

test("a new agent starts from the blank unified draft with no tools selected", () => {
  const draft = emptyAgentDraft("global");
  assert.deepEqual(draft.tools, []);
  assert.equal(draft.model, "");
  assert.equal(draft.thinkingLevel, "");
  // [] is a legal, writable choice — not a missing value.
  assert.deepEqual(agentWriteInput(draft).tools, []);
});

test("tool selections round-trip: '*' stays all-tools, explicit lists stay explicit", () => {
  assert.equal(agentWriteInput(draftFromAgent(definition({ tools: "*" }))).tools, "*");
  assert.deepEqual(
    agentWriteInput(draftFromAgent(definition({ tools: ["Read", "Bash"] }))).tools,
    ["Read", "Bash"],
  );
  assert.deepEqual(agentWriteInput(draftFromAgent(definition({ tools: [] }))).tools, []);
});

test("reopening a definition keeps every stored preference", () => {
  const opened = draftFromAgent(
    definition({
      tools: ["Read"],
      model: { providerId: "acct", modelId: "big" },
      fallbackModels: [{ providerId: "acct", modelId: "small" }],
      thinkingLevel: "high",
      maxTokens: 8192,
    }),
  );
  const written = agentWriteInput(opened);
  assert.deepEqual(written.model, { providerId: "acct", modelId: "big" });
  assert.deepEqual(written.fallbackModels, [{ providerId: "acct", modelId: "small" }]);
  assert.equal(written.thinkingLevel, "high");
  assert.equal(written.maxTokens, 8192);
  assert.equal(written.prompt, "You are a careful reasoner.");
});

test("the shared catalog ships only the default and general builtins", () => {
  const builtins = builtinAgentDefinitions();
  assert.deepEqual(builtins.map((a) => a.id), ["default", "general"]);
  const general = builtins.find((a) => a.id === "general");
  assert.equal(general.scope, "builtin");
  assert.equal(general.tools, "*");
  assert.equal(general.model, undefined);
  assert.equal(general.thinkingLevel, undefined);
  for (const role of ["explorer", "code-reviewer", "test-runner", "fixer", "ui-designer"]) {
    assert.doesNotMatch(launchSource, new RegExp(`id: ${role}`), `builtin still ships ${role}`);
    assert.ok(!builtins.some((a) => a.id === role), `builtin still ships ${role}`);
  }
});

test("the removed turn cap leaves no trace in the editor or the builtin catalog", () => {
  assert.doesNotMatch(launchSource, /maxTurns/);
  assert.doesNotMatch(editorSource, /maxTurns/);
});
