/**
 * Unified agent settings search surface.
 *
 * One Agents destination, one flat key list: no primary/subagent view
 * split, and no closed-editor fields (name, prompt) indexed as anchors.
 * The `agent.*` organization keys render through EN defaultValues until
 * the i18n catalogs land them, so they are asserted as keys, not text.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { en, flattenCatalog } from "@pi-desktop/i18n";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { AGENT_VIEW_KEYS, searchSettings, SETTINGS_NAV } = await import(
  "../src/lib/settings-search.ts"
);

const english = flattenCatalog(en);
const t = (key) => english[key] ?? key;

const settingsPage = readFileSync(
  join(here, "../src/features/settings/SettingsPage.tsx"),
  "utf8",
);
const agentsPage = readFileSync(
  join(here, "../src/components/settings/AgentAgentsPage.tsx"),
  "utf8",
);

test("Agents stay one search destination indexed by the unified keys", () => {
  const entries = SETTINGS_NAV.filter((entry) => entry.id === "agents");
  assert.equal(entries.length, 1, "agents must be one destination, not two");
  const entry = entries[0];
  assert.equal(entry.labelKey, "settings.nav.agents");
  for (const key of AGENT_VIEW_KEYS) {
    assert.ok(entry.keywordKeys.includes(key), `agents entry should index ${key}`);
  }
  assert.doesNotMatch(
    SETTINGS_NAV.map((item) => item.id).join(","),
    /primaryAgents|subagents/,
  );
  const hits = searchSettings("Context management", t);
  assert.deepEqual(hits, [
    { tab: "agents", tabLabelKey: "settings.nav.agents", rowKey: "settings.contextManagementTitle" },
  ]);
  const agentHits = searchSettings("Agents", t);
  assert.ok(
    agentHits.some((hit) => hit.tab === "agents" && hit.rowKey === "primaryAgent.title"),
    "Agents search hits primaryAgent.title",
  );
});

test("closed editor fields are neither indexed nor offered by search", () => {
  for (const key of ["primaryAgent.name", "primaryAgent.prompt"]) {
    assert.equal(AGENT_VIEW_KEYS.includes(key), false, `${key} lives in the editor sheet`);
  }
  assert.deepEqual(searchSettings("You are a …", t), []);
  assert.deepEqual(searchSettings("e.g. Code reviewer", t), []);
});

test("every indexed legacy key still renders text an anchor can match", () => {
  for (const key of AGENT_VIEW_KEYS.filter((candidate) => !candidate.startsWith("agent."))) {
    assert.ok(t(key).trim(), `${key} must render text an anchor can match`);
  }
  assert.ok(AGENT_VIEW_KEYS.includes("agent.organizationTitle"));
});

test("the settings page scroll target can match the classes the page renders", () => {
  for (const className of ["agent-capability-scope-note"]) {
    assert.match(agentsPage, new RegExp(`className="${className}"`));
    assert.ok(settingsPage.includes(`.settings-content .${className}`));
  }
  assert.ok(settingsPage.includes('closest<HTMLElement>(".agent-capability-group")'));
});
