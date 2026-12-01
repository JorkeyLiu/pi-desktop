/**
 * One display rule for the builtin identity: the builtin Agent's actual name is
 * `Default` (id `default`), localized by the renderer through its existing scope
 * identity. A user definition keeps its own name at every scope, including a
 * file that shadows id `default`; `agent` is the type word and an ordinary
 * user id, so it never renders as the builtin. An id the catalog does not
 * answer stays the raw id instead of being resolved to someone else's identity.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createInstance } from "i18next";
import { catalogs } from "@pi-desktop/i18n";

const {
  primaryAgentCatalogScope,
  primaryAgentDisplayLabel,
  primaryAgentDisplayName,
} = await import("../src/lib/primary-agent-display.ts");

const i18n = createInstance();
await i18n.init({
  lng: "en",
  resources: {
    en: { translation: catalogs.en },
    "zh-CN": { translation: catalogs["zh-CN"] },
  },
});

const en = (key) => i18n.getFixedT("en")(key);
const zh = (key) => i18n.getFixedT("zh-CN")(key);

const builtin = { id: "default", name: "Default", scope: "builtin", description: "", prompt: "" };
const shadow = { id: "default", name: "Nexus", scope: "global", description: "", prompt: "" };
const globalAgent = { id: "planner", name: "Planner", scope: "global", description: "", prompt: "" };
const projectAgent = {
  id: "local-review",
  name: "Local reviewer",
  scope: "project",
  description: "",
  prompt: "",
};

test("every shipped locale names the builtin default instead of the Agent type", () => {
  for (const [language, catalog] of Object.entries(catalogs)) {
    const label = catalog.primaryAgent?.builtinName;
    assert.equal(typeof label, "string", language);
    assert.ok(label.trim().length > 0, language);
    assert.notEqual(label, "Agent", language);
  }
  assert.equal(catalogs.en.primaryAgent.builtinName, "Default");
  assert.equal(catalogs["zh-CN"].primaryAgent.builtinName, "默认");
  assert.equal(catalogs["zh-TW"].primaryAgent.builtinName, "預設");
});

test("the builtin row's visible name is the localized default, not its raw name", () => {
  assert.equal(primaryAgentDisplayName(builtin, en), "Default");
  assert.equal(primaryAgentDisplayName(builtin, zh), "默认");
  // A stale host that still reports the old raw name is localized the same way.
  assert.equal(primaryAgentDisplayName({ ...builtin, name: "Agent" }, zh), "默认");
  // User definitions keep the name the user gave them.
  assert.equal(primaryAgentDisplayName(globalAgent, zh), "Planner");
  assert.equal(primaryAgentDisplayName(projectAgent, en), "Local reviewer");
  assert.equal(primaryAgentDisplayName({ id: "no-name", name: "", scope: "global" }, en), "no-name");
});

test("a resolved catalog answers the stored id, including a user file that shadows the builtin", () => {
  for (const [t, expectedBuiltin] of [
    [en, "Default"],
    [zh, "默认"],
  ]) {
    assert.equal(primaryAgentDisplayLabel("default", [builtin], t), expectedBuiltin);
    assert.equal(primaryAgentDisplayLabel("planner", [globalAgent], t), "Planner");
    assert.equal(primaryAgentDisplayLabel("local-review", [projectAgent], t), "Local reviewer");
    // Localization never renames a user definition that owns the builtin id.
    assert.equal(primaryAgentDisplayLabel("default", [shadow], t), "Nexus");
  }
  // A stale alias-shaped field on a document is data, not another identity.
  assert.equal(
    primaryAgentDisplayLabel(
      "legacy-planner",
      [{ ...globalAgent, aliases: ["legacy-planner"] }],
      en,
    ),
    "legacy-planner",
  );
});

test("an unanswered id stays explicit instead of borrowing another identity", () => {
  assert.equal(primaryAgentDisplayLabel("deleted-agent", [globalAgent], en), "deleted-agent");
  assert.equal(primaryAgentDisplayLabel("", [globalAgent], en), "Default");
  // Before the catalog lands the builtin id may show its localized name; a
  // custom id must not silently become the builtin persona's label.
  assert.equal(primaryAgentDisplayLabel("default", undefined, zh), "默认");
  assert.equal(primaryAgentDisplayLabel("deleted-agent", undefined, en), "deleted-agent");
  // `agent` is an ordinary user id: without a catalog row it stays explicit
  // instead of borrowing the builtin label.
  assert.equal(primaryAgentDisplayLabel("agent", undefined, zh), "agent");
  assert.equal(
    primaryAgentDisplayLabel(
      "agent",
      [{ id: "agent", name: "Agent", scope: "global", description: "", prompt: "" }],
      en,
    ),
    "Agent",
  );
});

test("a session's Agent label asks for that session's own catalog scope, never the active project", () => {
  assert.deepEqual(primaryAgentCatalogScope("/work/one/"), { projectPath: "/work/one/" });
  assert.deepEqual(primaryAgentCatalogScope("  /work/two "), { projectPath: "/work/two" });
  // A session with no project resolves globally; an omitted key would let the
  // host substitute whatever project happens to be open.
  assert.deepEqual(primaryAgentCatalogScope(undefined), { projectPath: null });
  assert.deepEqual(primaryAgentCatalogScope(null), { projectPath: null });
  assert.deepEqual(primaryAgentCatalogScope("   "), { projectPath: null });
});
