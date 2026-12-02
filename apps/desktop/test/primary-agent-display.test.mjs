/**
 * One display rule for a stored Agent id: what a surface shows is what the
 * runtime launches. Once the catalog answered, the shared launch-time resolver
 * decides, so a missing, removed, or switched-off definition shows the builtin
 * default the session actually runs. The builtin Agent's actual name is
 * `Default` (id `default`), localized by the renderer through its existing
 * scope identity. A user definition keeps its own name at every scope,
 * including a file that shadows id `default`; `agent` is the type word and an
 * ordinary user id, so it keeps its own definition's name and only borrows the
 * builtin label when no definition owns it. A pending read is not an answer:
 * until the catalog lands, only the builtin id resolves.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createInstance } from "i18next";
import { catalogs } from "@pi-desktop/i18n";

const { BUILTIN_PRIMARY_AGENT_PROMPT } = await import("@pi-desktop/shared");

const {
  primaryAgentCatalogScope,
  primaryAgentDisplayLabel,
  primaryAgentDisplayName,
  primaryAgentEffectiveId,
  primaryAgentSelectableAgents,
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
const customAgent = { id: "agent", name: "Agent", scope: "global", description: "", prompt: "" };
const disabledAgent = {
  id: "on-break",
  name: "On break",
  scope: "global",
  description: "",
  prompt: "",
  enabled: false,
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
  // A stale alias-shaped field on a document is data, not another identity: the
  // alias never resolves to Planner, so the launch falls back to the builtin.
  assert.equal(
    primaryAgentDisplayLabel(
      "legacy-planner",
      [{ ...globalAgent, aliases: ["legacy-planner"] }],
      en,
    ),
    "Default",
  );
});

test("a definition the catalog does not answer shows the persona the run would launch", () => {
  for (const [t, expected] of [
    [en, "Default"],
    [zh, "默认"],
  ]) {
    // Missing and removed definitions are not an active persona: the session
    // runs the builtin default, so the label is the same localized default.
    assert.equal(primaryAgentDisplayLabel("deleted-agent", [globalAgent], t), expected);
    // A switched-off definition resolves exactly like a missing one.
    assert.equal(primaryAgentDisplayLabel("on-break", [disabledAgent], t), expected);
    // An answered catalog with no matching row is authoritative, not pending.
    assert.equal(primaryAgentDisplayLabel("deleted-agent", [], t), expected);
    assert.equal(primaryAgentDisplayLabel("agent", [], t), expected);
    // An empty stored id already means the builtin identity.
    assert.equal(primaryAgentDisplayLabel("", [globalAgent], t), expected);
    // Only the builtin id may be shadowed: a user file that owns it answers.
    assert.equal(primaryAgentDisplayLabel("default", [], t), expected);
  }
  // The effective identity a picker checks is the same resolved one.
  assert.equal(primaryAgentEffectiveId("deleted-agent", [globalAgent]), "default");
  assert.equal(primaryAgentEffectiveId("on-break", [disabledAgent]), "default");
  assert.equal(primaryAgentEffectiveId("planner", [globalAgent]), "planner");
});

test("a legitimate definition keeps its own name, including a custom `agent` id", () => {
  assert.equal(primaryAgentDisplayLabel("agent", [customAgent], en), "Agent");
  // The user's name is not localized for a user-owned definition.
  assert.equal(primaryAgentDisplayLabel("agent", [customAgent], zh), "Agent");
  // Absent or blank name falls back to the definition's own id.
  assert.equal(primaryAgentDisplayLabel("agent", [{ ...customAgent, name: " " }], zh), "agent");
  assert.equal(primaryAgentEffectiveId("agent", [customAgent]), "agent");
});

test("a picker still offers the launch's builtin row when a switched-off shadow owns `default`", () => {
  // A user file that shadows the builtin id replaces its catalog row, so a
  // switched-off shadow leaves no available `default` definition at all.
  const disabledShadow = { ...shadow, enabled: false };
  const rows = primaryAgentSelectableAgents("default", [disabledShadow, globalAgent]);
  const defaults = rows.filter((row) => row.id === "default");
  // Exactly one row stands for the identity the session runs, and it is the
  // builtin persona — not the switched-off definition that replaced it.
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].scope, "builtin");
  assert.equal(primaryAgentDisplayName(defaults[0], zh), "默认");
  assert.equal(primaryAgentDisplayName(defaults[0], en), "Default");
  assert.equal(defaults[0].prompt, BUILTIN_PRIMARY_AGENT_PROMPT);
  // The picker checks that row because it carries the effective id.
  assert.equal(
    primaryAgentEffectiveId("default", [disabledShadow, globalAgent]),
    defaults[0].id,
  );
  // Other active definitions stay offered; the switched-off one never is.
  assert.deepEqual(rows.map((row) => row.id).sort(), ["default", "planner"]);
});

test("an available definition that owns the id adds no second builtin row", () => {
  // An enabled user file under the builtin id keeps its own row and its name.
  const shadowRows = primaryAgentSelectableAgents("default", [shadow, globalAgent]);
  assert.deepEqual(shadowRows.map((row) => row.id).sort(), ["default", "planner"]);
  assert.equal(shadowRows.find((row) => row.id === "default").scope, "global");
  assert.equal(primaryAgentDisplayName(shadowRows.find((row) => row.id === "default"), en), "Nexus");
  // The catalog's own builtin row is already the effective identity.
  const builtinRows = primaryAgentSelectableAgents("deleted-agent", [builtin, globalAgent]);
  assert.deepEqual(builtinRows.map((row) => row.id).sort(), ["default", "planner"]);
  assert.equal(builtinRows.find((row) => row.id === "default").scope, "builtin");
  // A custom definition under the ordinary id `agent` is offered once, as-is.
  const customRows = primaryAgentSelectableAgents("agent", [customAgent, globalAgent]);
  assert.deepEqual(customRows.map((row) => row.id).sort(), ["agent", "planner"]);
  assert.equal(primaryAgentDisplayName(customRows.find((row) => row.id === "agent"), zh), "Agent");
  assert.equal(primaryAgentEffectiveId("agent", [customAgent, globalAgent]), "agent");
});

test("a picker invents no row before the catalog lands, and one after it answered", () => {
  // A pending read asserts nothing about the identity.
  assert.deepEqual(primaryAgentSelectableAgents("deleted-agent", undefined), []);
  assert.deepEqual(primaryAgentSelectableAgents("default", undefined), []);
  // An answered catalog with no available definition still runs the builtin
  // default, so that identity is offered exactly once.
  const emptyAnswer = primaryAgentSelectableAgents("deleted-agent", [disabledAgent]);
  assert.deepEqual(emptyAnswer.map((row) => row.id), ["default"]);
  assert.equal(emptyAnswer[0].scope, "builtin");
  // An answered id keeps its own row only.
  assert.deepEqual(
    primaryAgentSelectableAgents("planner", [globalAgent]).map((row) => row.id),
    ["planner"],
  );
});

test("before the catalog lands only the builtin id resolves", () => {
  // A pending read must not announce a fallback it has not verified.
  assert.equal(primaryAgentDisplayLabel("default", undefined, zh), "默认");
  assert.equal(primaryAgentDisplayLabel("deleted-agent", undefined, en), "deleted-agent");
  assert.equal(primaryAgentDisplayLabel("agent", undefined, zh), "agent");
  assert.equal(primaryAgentEffectiveId("default", undefined), "default");
  assert.equal(primaryAgentEffectiveId("deleted-agent", undefined), "deleted-agent");
  assert.equal(primaryAgentEffectiveId("agent", undefined), "agent");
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
