import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readComposerModule, readComposerSource } from "./helpers/composer-source.mjs";

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

const composerSource = await readComposerSource();
const picker = await readComposerModule("ComposerAgentPicker.tsx");
const toolbar = await read("../src/features/chat/composer/ComposerToolbar.tsx");
const composer = await read("../src/components/Composer.tsx");

test("the Agent selector lists builtin, global, and project Agents with scope badges", () => {
  // One entry per scope-qualified id; the project catalog shadows globals.
  assert.match(
    composerSource,
    /key=\{`\$\{agent\.scope\}:\$\{agent\.id\}`\}/,
  );
  assert.match(composerSource, /role="menuitemradio"/);
  assert.match(composerSource, /aria-checked=\{agent\.id === agentId\}/);
  assert.match(composerSource, /className="composer-agent-scope"/);
  assert.match(composerSource, /scopeBadgeKey\(agent\.scope\)/);
  assert.match(composerSource, /primaryAgent\.scopeGlobal/);
  assert.match(composerSource, /primaryAgent\.scopeProject/);
  assert.match(composerSource, /primaryAgent\.scopeBuiltin/);
  // The current Agent is checked; descriptions travel as titles.
  assert.match(composerSource, /title=\{agent\.description \|\| undefined\}/);
  assert.match(composerSource, /className="composer-agent-status"/);
});

test("choosing an Agent configures the session without touching model or permission", () => {
  assert.match(
    picker,
    /await configureActiveSession\(\{\s*agentId: next\.id,\s*providerId,\s*modelId,\s*thinkingLevel,\s*\}\)/,
  );
  assert.doesNotMatch(picker, /permissionMode/);
  assert.doesNotMatch(picker, /configureActiveSession\(\{[\s\S]*?modelId:\s*\n/);
});

test("the selector offers settings management for the primary Agent list", () => {
  assert.match(composerSource, /primaryAgent\.manage/);
  assert.match(composerSource, /setSettingsTab\("agents"\)/);
});

test("the composer feeds the selector the active, draft, or default Agent", () => {
  assert.match(
    composer,
    /activeSession\?\.agentId \?\? draftConfiguration\?\.agentId \?\? settings\?\.defaultAgentId \?\? BUILTIN_PRIMARY_AGENT_ID/,
  );
  assert.match(toolbar, /<ComposerAgentPicker/);
  assert.match(toolbar, /agentId=\{agentId\}/);
  // No Plan/Goal options, approval UI, planning state, or mode warnings in the picker.
  assert.doesNotMatch(picker, /"plan"|"goal"/);
  assert.doesNotMatch(picker, /defaultMode|mode ===/);
});

test("the Agent chip uses the UserRound person glyph, not Bot or Shield", () => {
  assert.match(picker, /IconUser/);
  assert.match(picker, /<IconUser size=\{14\}/);
  assert.doesNotMatch(picker, /Shield/);
  assert.doesNotMatch(picker, /IconBot/);
});
