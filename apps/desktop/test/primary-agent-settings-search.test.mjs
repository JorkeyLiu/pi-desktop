/**
 * Primary-agent settings search and anchor behavior (F8).
 *
 * The merged Agent destination must stay a single search entry with two peer
 * views, and its anchors must land on text the page actually renders. Fields
 * that only exist inside the closed editor sheet (name, persona prompt) used
 * to be indexed and could never be scrolled to, so they are asserted gone.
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
const {
  AGENTS_VIEW_LABEL_KEYS,
  PRIMARY_AGENT_VIEW_KEYS,
  SUBAGENT_VIEW_KEYS,
  agentsViewForAnchor,
  searchSettings,
  SETTINGS_NAV,
} = await import("../src/lib/settings-search.ts");

const english = flattenCatalog(en);
const t = (key) => english[key] ?? key;

const settingsPage = readFileSync(join(here, "../src/features/settings/SettingsPage.tsx"), "utf8");
const capabilityLayout = readFileSync(
  join(here, "../src/components/settings/AgentCapabilityLayout.tsx"),
  "utf8",
);

test("Primary agents stay one Agent search entry with Primary and Subagent views", () => {
  const entries = SETTINGS_NAV.filter((entry) => entry.id === "agents");
  assert.equal(entries.length, 1, "agents must be one destination, not two");
  const entry = entries[0];
  assert.equal(entry.labelKey, "settings.nav.agents");
  for (const view of [AGENTS_VIEW_LABEL_KEYS.primary, AGENTS_VIEW_LABEL_KEYS.subagent]) {
    assert.ok(entry.keywordKeys.includes(view), `agents entry should index ${view}`);
  }
  // The removed legacy destinations are aliases of the merged one, not rows.
  assert.doesNotMatch(
    SETTINGS_NAV.map((item) => item.id).join(","),
    /primaryAgents,|,primaryAgents/,
  );

  const hits = searchSettings("Primary agents", t);
  assert.deepEqual(hits, [
    { tab: "agents", tabLabelKey: "settings.nav.agents", rowKey: "primaryAgent.title" },
  ]);
});

const primaryAgentPage = readFileSync(
  join(here, "../src/components/settings/AgentPrimaryAgentsPage.tsx"),
  "utf8",
);

test("closed editor fields are neither indexed nor anchorable", () => {
  for (const key of ["primaryAgent.name", "primaryAgent.prompt"]) {
    assert.equal(
      PRIMARY_AGENT_VIEW_KEYS.includes(key),
      false,
      `${key} only exists inside the closed editor sheet`,
    );
    assert.equal(agentsViewForAnchor(key), null, `${key} cannot scroll anywhere`);
  }
  // The editor's persona-prompt placeholder is only on screen with the sheet
  // open, so a search for it must not offer the Agent destination.
  assert.deepEqual(searchSettings("You are a …", t), []);
  assert.deepEqual(searchSettings("e.g. Code reviewer", t), []);
});

test("every rendered Primary-agent anchor selects the Primary view", () => {
  for (const key of PRIMARY_AGENT_VIEW_KEYS) {
    assert.equal(agentsViewForAnchor(key), "primary", key);
    assert.ok(t(key).trim(), `${key} must render text an anchor can match`);
  }
  assert.equal(agentsViewForAnchor(AGENTS_VIEW_LABEL_KEYS.primary), "primary");
});

test("Subagent anchors select the Subagent view of the same destination", () => {
  for (const key of SUBAGENT_VIEW_KEYS) {
    assert.equal(agentsViewForAnchor(key), "subagent", key);
  }
  assert.equal(agentsViewForAnchor(AGENTS_VIEW_LABEL_KEYS.subagent), "subagent");
  assert.equal(agentsViewForAnchor("settings.defaultAgent"), null);
  assert.equal(agentsViewForAnchor(null), null);
});

test("the settings page scroll target can match the classes the page renders", () => {
  // Group label and empty state live in the shared capability layout; the scope
  // note is rendered by the pages themselves.
  for (const className of ["agent-capability-group-label", "agent-capability-empty-message"]) {
    assert.match(
      capabilityLayout,
      new RegExp(`className=["'][^"']*${className}`),
      `${className} must exist in the capability layout`,
    );
    assert.ok(
      settingsPage.includes(`.settings-content .${className}`),
      `SettingsPage anchor selector must include .${className}`,
    );
  }
  assert.match(
    primaryAgentPage,
    /className="agent-capability-scope-note"/,
    "the Primary-agent page must render the scope note the anchor looks for",
  );
  assert.ok(settingsPage.includes(".settings-content .agent-capability-scope-note"));
  // Group and empty containers are the scroll units for those anchors.
  assert.ok(settingsPage.includes('closest<HTMLElement>(".agent-capability-group")'));
  assert.ok(settingsPage.includes('closest<HTMLElement>(".agent-capability-empty")'));
});
