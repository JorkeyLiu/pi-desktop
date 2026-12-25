/**
 * Source contract for where execution policy lives after unification.
 * Wakeup / self-handoff are global AppSettings, not
 * per-agent definition fields: the unified Agents page keeps the former
 * Subagents page execution section at its top, while the per-agent editor
 * exposes no delegation or turn-cap switches.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const page = readFileSync(
  new URL("../src/components/settings/AgentAgentsPage.tsx", import.meta.url),
  "utf8",
);
const editor = readFileSync(
  new URL("../src/components/settings/AgentEditorSheet.tsx", import.meta.url),
  "utf8",
);

test("the unified Agents page groups context and execution sections on top", () => {
  assert.match(page, /data-testid="main-self-handoff-section"/);
  assert.match(page, /settings\.contextManagementTitle/);
  assert.match(page, /data-testid="agent-execution-section"/);
  assert.match(page, /settings\.subagentExecutionTitle/);
  assert.match(page, /<SubagentWakeSettings settings=\{settings\} saveSettings=\{saveSettings\} \/>/);
  assert.match(page, /<SubagentSelfHandoffSettings/);
  assert.doesNotMatch(page, /SubagentContinueOnTextSettings|subagentContinueOnText/);
  const search = readFileSync(new URL("../src/lib/settings-search.ts", import.meta.url), "utf8");
  assert.doesNotMatch(search, /subagentContinueOnText/);
  assert.match(page, /mergeSettingsPatch\(current, patch\)/);
  assert.match(page, /createSerializedSaver\(\)/);
  // Context and execution sections precede the registry list section.
  assert.ok(
    page.indexOf("main-self-handoff-section") < page.indexOf("agent-execution-section"),
    "context section should render above execution section",
  );
  assert.ok(
    page.indexOf("agent-execution-section") < page.indexOf("agent-list-heading"),
    "execution section should render above the registry",
  );
});

test("the unified definition UI carries no delegation or turn-cap switches", () => {
  for (const source of [page, editor]) {
    assert.doesNotMatch(source, /canDelegate|maxTurns|inheritTools/);
  }
  assert.doesNotMatch(editor, /SubagentWakeSettings|SubagentSelfHandoffSettings/);
});

test("agent.* keys exist in both locale catalogs", () => {
  const en = readFileSync(
    new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
    "utf8",
  );
  const zh = readFileSync(
    new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
    "utf8",
  );
  for (const key of [
    "toolsAll", "toolsExplicit", "toolsNone", "toolsHint",
    "organizationTitle", "organizationHint", "organizationRoot",
    "organizationParentFor", "organizationParentLabel", "organizationParentMissing",
    "organizationCycle", "organizationSelfParent", "organizationInvalid",
    "organizationSave", "organizationSaved", "organizationGone",
  ]) {
    assert.match(en, new RegExp(`^    ${key}:`, "m"), `en agent.${key}`);
    assert.match(zh, new RegExp(`^    ${key}:`, "m"), `zh-CN agent.${key}`);
  }
});
