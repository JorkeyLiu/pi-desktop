/**
 * Unified agent draft round-trips.
 *
 * One definition shape serves every agent: opening a document and saving it
 * untouched must reproduce tools ("*" | explicit | []), the model pin object,
 * fallbacks, thinking level and maxTokens — and explicit clears stay clears.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  agentDraftError,
  agentWriteInput,
  draftFromAgent,
  emptyAgentDraft,
  isAgentIdTaken,
  ordinaryToolList,
} = await import("../src/components/settings/agent-draft.ts");

const agent = (over = {}) => ({
  id: "reasoner",
  name: "Reasoner",
  description: "Thinks carefully",
  prompt: "You are a careful reasoner.",
  tools: "*",
  scope: "global",
  ...over,
});

test("a fresh draft with no tools is legal and writes []", () => {
  const draft = emptyAgentDraft("global");
  const input = agentWriteInput({ ...draft, id: "thinker", prompt: "Think." });
  assert.deepEqual(input.tools, []);
});

test("tools '*' round-trips through draft and write input", () => {
  const draft = draftFromAgent(agent());
  assert.equal(draft.tools, "*");
  assert.equal(agentWriteInput(draft).tools, "*");
});

test("an explicit tool list round-trips unchanged", () => {
  const draft = draftFromAgent(agent({ tools: ["Read", "Grep"] }));
  assert.deepEqual(draft.tools, ["Read", "Grep"]);
  assert.deepEqual(agentWriteInput(draft).tools, ["Read", "Grep"]);
});

test("delegation and position tools are stripped from explicit lists", () => {
  assert.deepEqual(
    ordinaryToolList(["Read", "Task", "TaskWait", "EnterPlanMode", "Bash"]),
    ["Read", "Bash"],
  );
  const draft = draftFromAgent(agent({ tools: ["Read", "Task"] }));
  assert.deepEqual(draft.tools, ["Read"]);
});

test("model pin, fallbacks, thinking and maxTokens round-trip as objects", () => {
  const draft = draftFromAgent(
    agent({
      model: { providerId: "anthropic", modelId: "claude-x" },
      fallbackModels: [{ providerId: "openai", modelId: "gpt-y" }],
      thinkingLevel: "high",
      maxTokens: 4096,
    }),
  );
  assert.equal(draft.model, "anthropic/claude-x");
  const input = agentWriteInput(draft);
  assert.deepEqual(input.model, { providerId: "anthropic", modelId: "claude-x" });
  assert.deepEqual(input.fallbackModels, [
    { providerId: "openai", modelId: "gpt-y" },
  ]);
  assert.equal(input.thinkingLevel, "high");
  assert.equal(input.maxTokens, 4096);
});

test("an orphan pin the picker cannot offer stays a valid provider/model string", () => {
  const draft = draftFromAgent(
    agent({ model: { providerId: "custom-name", modelId: "some-model" } }),
  );
  assert.equal(draft.model, "custom-name/some-model");
  assert.deepEqual(agentWriteInput(draft).model, {
    providerId: "custom-name",
    modelId: "some-model",
  });
});

test("cleared preferences write explicit nulls, and 'omit' thinking is preserved", () => {
  const base = draftFromAgent(
    agent({
      model: { providerId: "p", modelId: "m" },
      thinkingLevel: "omit",
      maxTokens: 1024,
    }),
  );
  const omitted = agentWriteInput(base);
  assert.equal(omitted.thinkingLevel, "omit");

  const cleared = agentWriteInput({ ...base, model: "", thinkingLevel: "", maxTokens: 0 });
  assert.equal(cleared.model, null);
  assert.equal(cleared.thinkingLevel, null);
  assert.equal(cleared.maxTokens, null);
  assert.deepEqual(cleared.fallbackModels, []);
});

test("an untouched name is omitted while a touched empty name is an explicit clear", () => {
  const loaded = draftFromAgent(agent());
  assert.equal("name" in agentWriteInput(loaded), false);
  const cleared = agentWriteInput({ ...loaded, name: "", nameTouched: true });
  assert.equal(cleared.name, "");
});

test("draft validation requires a usable id and a prompt, and rejects bad pins", () => {
  const draft = draftFromAgent(agent());
  assert.equal(agentDraftError(draft), null);
  assert.equal(agentDraftError({ ...draft, id: "" }), "idRequired");
  assert.equal(agentDraftError({ ...draft, id: "Not Valid" }), "idInvalid");
  assert.equal(agentDraftError({ ...draft, prompt: "  " }), "promptRequired");
  assert.equal(agentDraftError({ ...draft, model: "noslash" }), "modelInvalid");
});

test("isAgentIdTaken ignores the editor's own original id and other scopes", () => {
  const rows = [
    { id: "reasoner", scope: "global" },
    { id: "reasoner", scope: "project" },
  ];
  assert.equal(isAgentIdTaken("reasoner", rows, "global", "reasoner"), false);
  assert.equal(isAgentIdTaken("other", rows, "global", null), false);
  assert.equal(isAgentIdTaken("reasoner", rows, "global", null), true);
  assert.equal(isAgentIdTaken("reasoner", rows, "project", null), true);
  assert.equal(isAgentIdTaken("", rows, "global", null), false);
});
