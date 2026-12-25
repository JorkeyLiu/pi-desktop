/**
 * Main-session self-handoff settings — interactive user path.
 *
 * The real `MainSelfHandoffSettings` and `SubagentSelfHandoffSettings` rows
 * (the same shared threshold cluster the Agent page mounts) are rendered in a
 * real Electron DOM and driven the way a user drives them: open the mode
 * menu, pick a mode, type a value, blur. Assertions read saved patches,
 * merged settings, and the rendered trigger/input — never a source regex.
 * A "reload" remounts the rows from the persisted settings object the saves
 * produced. The subagent row is driven too, to prove the two settings are
 * independent in both directions.
 *
 * Pure-model checks (atomic merge, full-window percent denominator) run in
 * the same file without Electron.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { mergeSettingsPatch } from "../src/lib/subagent-settings-save.ts";
import { SETTINGS_NAV } from "../src/lib/settings-search.ts";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

// ---------------------------------------------------------------------------
// Pure model: atomic merge + independence + full-window percent denominator.
// ---------------------------------------------------------------------------

test("mergeSettingsPatch replaces each handoff section atomically and independently", () => {
  const current = {
    mainSelfHandoff: { kind: "context-tokens", value: 200_000 },
    subagentSelfHandoff: { kind: "context-tokens", value: 150_000 },
  };
  const next = mergeSettingsPatch(current, {
    mainSelfHandoff: { kind: "context-percent", value: 65 },
  });
  assert.deepEqual(next.mainSelfHandoff, { kind: "context-percent", value: 65 }, "no stale token value leaks into the percent kind");
  assert.deepEqual(next.subagentSelfHandoff, { kind: "context-tokens", value: 150_000 }, "a main patch never touches the subagent section");

  const off = mergeSettingsPatch(next, { mainSelfHandoff: { kind: "off" } });
  assert.deepEqual(off.mainSelfHandoff, { kind: "off" });
  assert.deepEqual(off.subagentSelfHandoff, { kind: "context-tokens", value: 150_000 });

  const subOff = mergeSettingsPatch(off, { subagentSelfHandoff: { kind: "off" } });
  assert.deepEqual(subOff.mainSelfHandoff, { kind: "off" }, "a subagent patch never touches the main section");
  assert.deepEqual(subOff.subagentSelfHandoff, { kind: "off" });
});

test("the context management section groups main and subagent self-handoff above execution management", () => {
  const page = read("../src/components/settings/AgentAgentsPage.tsx");
  assert.match(page, /data-testid="main-self-handoff-section"/);
  assert.match(page, /settings\.contextManagementTitle/);
  assert.match(page, /<MainSelfHandoffSettings/);
  assert.match(page, /<SubagentSelfHandoffSettings/);
  assert.ok(
    page.indexOf("main-self-handoff-section") < page.indexOf("agent-execution-section"),
    "context management section renders before the execution management section",
  );
  // Both self-handoff rows sit inside the context management section.
  const contextSection = page.slice(page.indexOf("main-self-handoff-section"));
  const contextBody = contextSection.slice(0, contextSection.indexOf("</section>"));
  assert.ok(contextBody.includes("MainSelfHandoffSettings"), "main handoff inside context section");
  assert.ok(contextBody.includes("SubagentSelfHandoffSettings"), "subagent handoff inside context section");
  assert.ok(
    contextBody.indexOf("MainSelfHandoffSettings") < contextBody.indexOf("SubagentSelfHandoffSettings"),
    "main self-handoff renders first inside context management",
  );
  // Global AppSettings only: the per-agent editor never carries it.
  assert.doesNotMatch(read("../src/components/settings/AgentEditorSheet.tsx"), /MainSelfHandoffSettings|mainSelfHandoff/);
});

test("settings search indexes the main self-handoff row in both locales' keys", () => {
  const agents = SETTINGS_NAV.find((entry) => entry.id === "agents");
  assert.ok(agents, "agents settings nav entry exists");
  for (const key of [
    "settings.mainSelfHandoffTitle",
    "settings.mainSelfHandoffDesc",
    "settings.mainSelfHandoffKindDesc",
    "settings.mainSelfHandoffKindContextPercent",
    "settings.mainSelfHandoffUnitPercent",
  ]) {
    assert.ok(agents.keywordKeys.includes(key), `agents nav indexes ${key}`);
  }
});

test("every main self-handoff key exists in both locale catalogs with the runtime-owned wording", () => {
  const en = read("../../../packages/i18n/src/locales/en/index.ts");
  const zh = read("../../../packages/i18n/src/locales/zh-CN/index.ts");
  for (const key of [
    "mainSelfHandoffTitle",
    "mainSelfHandoffDesc",
    "mainSelfHandoffKindDesc",
    "mainSelfHandoffThreshold",
    "mainSelfHandoffKindContextTokens",
    "mainSelfHandoffKindContextPercent",
    "mainSelfHandoffKindOff",
    "mainSelfHandoffUnitKTokens",
    "mainSelfHandoffUnitPercent",
  ]) {
    assert.match(en, new RegExp(`^    ${key}:`, "m"), `en ${key}`);
    assert.match(zh, new RegExp(`^    ${key}:`, "m"), `zh-CN ${key}`);
  }
  // The copy must describe the settled runtime-owned protocol: at the
  // configured threshold the runtime sends one isolated summary request,
  // never claim the model writes its own handoff, that no summary is
  // generated, or an exact UI-displayed token measurement.
  assert.match(en, /runtime sends one isolated summary request at a safe turn boundary/);
  assert.match(en, /message-flow history plus that latest handoff summary/);
  assert.match(zh, /隔离的摘要请求/);
  assert.doesNotMatch(en, /write its own handoff|No summary is generated for you/);
  assert.doesNotMatch(zh, /不会为你生成摘要/);
  assert.match(en, /full configured context window/);
  assert.match(en, /not the exact number the context display shows/);
  assert.match(en, /next launch, like a model switch/);
  assert.doesNotMatch(en, /installs a message-flow rebuild/);
});

// ---------------------------------------------------------------------------
// Interactive: the real rows in an Electron DOM.
// ---------------------------------------------------------------------------

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { mergeSettingsPatch } from "../../apps/desktop/src/lib/subagent-settings-save";
import { MainSelfHandoffSettings } from "../../apps/desktop/src/components/settings/MainSelfHandoffSettings";
import { SubagentSelfHandoffSettings } from "../../apps/desktop/src/components/settings/SubagentSelfHandoffSettings";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/base.css";
import "../../apps/desktop/src/styles/ui-kit.css";
import "../../apps/desktop/src/styles/settings.css";

await i18n.use(initReactI18next).init({
  lng: "en",
  keySeparator: false,
  fallbackLng: "en",
  resources: {
    en: { translation: flattenCatalog(catalogs.en) },
    "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) },
  },
  interpolation: { escapeValue: false },
});

window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  invoke() { return Promise.resolve({ ok: true, data: {} }); },
};

const toasts = [];
useAppStore.setState({
  showToast: (message, options) => { toasts.push({ message: message, variant: options && options.variant }); },
});

const saves = [];
let persisted = {
  mainSelfHandoff: { kind: "off" },
  subagentSelfHandoff: { kind: "context-tokens", value: 150000 },
};

function Harness() {
  const [settings, setSettings] = React.useState(persisted);
  const saveSettings = async (patch) => {
    saves.push(JSON.parse(JSON.stringify(patch)));
    const next = mergeSettingsPatch(settings, patch);
    persisted = next;
    setSettings(next);
  };
  return (
    <div>
      <section data-testid="main-self-handoff-section">
        <div data-fixture="main">
          <MainSelfHandoffSettings settings={settings} saveSettings={saveSettings} />
        </div>
      </section>
      <section data-testid="agent-execution-section">
        <div data-fixture="subagent">
          <SubagentSelfHandoffSettings settings={settings} saveSettings={saveSettings} />
        </div>
      </section>
    </div>
  );
}

const host = document.createElement("div");
document.body.appendChild(host);
let rootNode = null;
function mount() {
  if (rootNode) rootNode.unmount();
  host.innerHTML = "";
  rootNode = createRoot(host);
  flushSync(() => rootNode.render(<Harness />));
}
mount();

const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }

const scope = (which) => document.querySelector('[data-fixture="' + which + '"]');
const triggerLabel = (which) =>
  scope(which)?.querySelector("button.settings-menu-select-trigger .settings-menu-select-trigger-label")?.textContent?.trim() ?? null;
const valueInput = (which) => scope(which)?.querySelector("input.settings-threshold-input") ?? null;
const unitText = (which) => scope(which)?.querySelector(".settings-number-unit")?.textContent?.trim() ?? null;

async function pickMode(which, optionText) {
  const trigger = scope(which)?.querySelector("button.settings-menu-select-trigger");
  check(trigger, which + ": mode trigger rendered");
  trigger.scrollIntoView({ block: "center" });
  flushSync(() => trigger.click());
  await settle();
  const options = Array.from(document.querySelectorAll(".settings-menu-select-menu [role='option']"));
  const hit = options.find((o) => o.textContent.trim().replace(/\s+/g, " ").includes(optionText));
  check(hit, which + ": menu option '" + optionText + "' offered (saw: " + options.map((o) => o.textContent.trim()).join(" | ") + ")");
  flushSync(() => hit.click());
  await settle();
}

async function typeValue(which, text) {
  const input = valueInput(which);
  check(input, which + ": numeric field rendered");
  input.scrollIntoView({ block: "center" });
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(input, text);
  // A lone synthetic "input" event is not adopted by React's controlled
  // number field (its value tracker swallows it, so the draft never moves
  // and blur commits the stale value). Fire input+change together, the
  // sequence the proven wake-kind user-path harness uses for this row.
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  check(valueInput(which)?.value === text, which + ": typed draft adopted, saw " + valueInput(which)?.value);
  input.blur();
  // Headless/hidden windows may drop the native blur path; fire the same
  // focusout/blur pair the proven wake-kind harness fires.
  input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  input.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
  await settle();
}

const lastSave = () => saves[saves.length - 1];

window.probe = {
  async initial() {
    await settle();
    check(triggerLabel("main") === i18n.t("settings.mainSelfHandoffKindOff"), "main defaults to Off, saw " + triggerLabel("main"));
    check(valueInput("main") === null, "off renders no numeric field");
    check(triggerLabel("subagent") === i18n.t("settings.subagentSelfHandoffKindContextTokens"), "subagent starts on Context size");
    check(valueInput("subagent")?.value === "150", "subagent shows 150k, saw " + valueInput("subagent")?.value);
    const help = scope("main")?.querySelector("button.ui-help-icon");
    const helpText = help?.getAttribute("aria-label") ?? "";
    check(helpText.includes(i18n.t("settings.mainSelfHandoffDesc")), "help carries the runtime-owned description");
    check(helpText.includes("full configured context window"), "help states the full-window percent denominator: " + helpText);
    check(helpText.includes("not the exact number the context display shows"), "help states the runtime estimate is authoritative: " + helpText);
    check(helpText.includes("runtime sends one isolated summary request"), "help states the runtime sends an isolated summary request: " + helpText);
    check(!helpText.includes("No summary is generated for you"), "help no longer claims no summary is generated");
    return { saves: saves.length, helpText: helpText };
  },
  async toPercent() {
    const before = saves.length;
    await pickMode("main", i18n.t("settings.mainSelfHandoffKindContextPercent"));
    check(saves.length === before + 1, "mode pick saved exactly once");
    check(JSON.stringify(lastSave()) === JSON.stringify({ mainSelfHandoff: { kind: "context-percent", value: 80 } }),
      "percent pick saves the remembered default 80, saw " + JSON.stringify(lastSave()));
    check(!("subagentSelfHandoff" in lastSave()), "main save carries no subagent section");
    check(valueInput("main")?.value === "80", "percent field shows 80, saw " + valueInput("main")?.value);
    check(unitText("main") === "%", "percent unit shown, saw " + unitText("main"));
    check(persisted.subagentSelfHandoff.value === 150000 && persisted.subagentSelfHandoff.kind === "context-tokens",
      "subagent setting untouched by the main pick");
    return { save: lastSave() };
  },
  async editPercent() {
    await typeValue("main", "65");
    check(JSON.stringify(lastSave()) === JSON.stringify({ mainSelfHandoff: { kind: "context-percent", value: 65 } }),
      "percent edit saved 65, saw " + JSON.stringify(lastSave()));
    check(valueInput("main")?.value === "65", "field keeps 65");
    return { save: lastSave() };
  },
  async invalidInput() {
    const before = saves.length;
    await typeValue("main", "");
    check(saves.length === before, "blank input never saves");
    check(valueInput("main")?.value === "65", "blank input reverts to the saved 65, saw " + valueInput("main")?.value);
    await typeValue("main", "999");
    check(JSON.stringify(lastSave()) === JSON.stringify({ mainSelfHandoff: { kind: "context-percent", value: 100 } }),
      "out-of-range input clamps to the 100 bound, saw " + JSON.stringify(lastSave()));
    await typeValue("main", "65");
    check(lastSave().mainSelfHandoff.value === 65, "value restored to 65 after clamp check");
    return { saves: saves.length - before };
  },
  async toTokens() {
    await pickMode("main", i18n.t("settings.mainSelfHandoffKindContextTokens"));
    check(JSON.stringify(lastSave()) === JSON.stringify({ mainSelfHandoff: { kind: "context-tokens", value: 200000 } }),
      "token pick saves the remembered 200k default in tokens, saw " + JSON.stringify(lastSave()));
    check(valueInput("main")?.value === "200", "token field edits in k tokens, saw " + valueInput("main")?.value);
    check(unitText("main") === "k tokens", "k-token unit shown");
    await typeValue("main", "120");
    check(JSON.stringify(lastSave()) === JSON.stringify({ mainSelfHandoff: { kind: "context-tokens", value: 120000 } }),
      "token edit converts k tokens to stored tokens, saw " + JSON.stringify(lastSave()));
    return { saves: saves.slice(-2) };
  },
  async subagentIndependence() {
    const mainBefore = JSON.stringify(persisted.mainSelfHandoff);
    await pickMode("subagent", i18n.t("settings.subagentSelfHandoffKindToolCalls"));
    check(lastSave().subagentSelfHandoff?.kind === "tool-calls", "subagent pick saved tool-calls, saw " + JSON.stringify(lastSave()));
    check(!("mainSelfHandoff" in lastSave()), "subagent save carries no main section");
    check(JSON.stringify(persisted.mainSelfHandoff) === mainBefore, "main setting untouched by the subagent pick");
    check(triggerLabel("main") === i18n.t("settings.mainSelfHandoffKindContextTokens"), "main trigger still shows Context size");
    check(valueInput("main")?.value === "120", "main value still 120k");
    return { save: lastSave(), main: persisted.mainSelfHandoff };
  },
  async toOff() {
    await pickMode("main", i18n.t("settings.mainSelfHandoffKindOff"));
    check(JSON.stringify(lastSave()) === JSON.stringify({ mainSelfHandoff: { kind: "off" } }),
      "off pick saves a valueless section, saw " + JSON.stringify(lastSave()));
    check(valueInput("main") === null, "off removes the numeric field");
    return { save: lastSave() };
  },
  async reload() {
    // A fresh mount reads only the persisted object the saves produced —
    // the same object a relaunch would read back from settings storage.
    mount();
    await settle();
    check(triggerLabel("main") === i18n.t("settings.mainSelfHandoffKindOff"), "reloaded main reads back Off");
    check(triggerLabel("subagent") === i18n.t("settings.subagentSelfHandoffKindToolCalls"), "reloaded subagent reads back tool-calls");
    await pickMode("main", i18n.t("settings.mainSelfHandoffKindContextPercent"));
    check(valueInput("main")?.value === "80", "a fresh mount offers the remembered percent default 80, saw " + valueInput("main")?.value);
    await typeValue("main", "65");
    check(lastSave().mainSelfHandoff.value === 65, "percent re-saved as 65 after reload, saw " + JSON.stringify(lastSave()));
    return { persisted: JSON.parse(JSON.stringify(persisted)) };
  },
  async zhLocale() {
    await i18n.changeLanguage("zh-CN");
    await settle();
    // Force the percent value back through a reload so the zh labels render
    // from the persisted section, not from en drafts.
    mount();
    await settle();
    check(triggerLabel("main") === i18n.t("settings.mainSelfHandoffKindContextPercent"), "zh trigger shows the percent label, saw " + triggerLabel("main"));
    check(valueInput("main")?.value === "65", "zh reload keeps 65");
    const help = scope("main")?.querySelector("button.ui-help-icon")?.getAttribute("aria-label") ?? "";
    check(help.includes(i18n.t("settings.mainSelfHandoffDesc")), "zh help carries the localized runtime-owned description");
    check(help.includes("隔离的摘要请求"), "zh help states the runtime sends an isolated summary request: " + help);
    return { trigger: triggerLabel("main"), helpPrefix: help.slice(0, 40) };
  },
};
`;

test("main self-handoff settings: interactive mode/value/save/reload/invalid/independence", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  timeout: 180_000,
}, async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.main-self-handoff-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
        "@pi-desktop/plugin-sdk": join(root, "packages/plugin-sdk/src"),
      },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty" },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><link rel="stylesheet" href="renderer.css"><script type="module" src="renderer.js"></script>');
    // The fixture imports the real stylesheets; esbuild emits renderer.css
    // next to renderer.js only when they are bundled as css entries, so the
    // link may 404 in this harness — layout is not under test, interaction is.
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1280, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const consoleErrors = [];
  win.webContents.on("console-message", (event) => {
    if (event.level === "error" && !/Failed to construct 'URL': Invalid URL/.test(event.message)) consoleErrors.push(event.message);
  });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const run = async (expression) => {
      try { return await win.webContents.executeJavaScript(expression); }
      catch (error) { throw new Error(expression.slice(0, 60) + " -> " + (error && error.message ? error.message : String(error))); }
    };
    const results = {};
    for (const step of ["initial", "toPercent", "editPercent", "invalidInput", "toTokens", "subagentIndependence", "toOff", "reload", "zhLocale"]) {
      results[step] = await run("window.probe." + step + "()");
    }
    await run("new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(resolve); }); })");
    const shot = await win.webContents.capturePage();
    results.screenshotBytes = shot.toPNG().length;
    if (consoleErrors.length) throw new Error("renderer console errors: " + JSON.stringify(consoleErrors));
    console.log("MAIN_HANDOFF_SETTINGS_PROBE " + JSON.stringify({ passed: true, results: results }));
    app.exit(0);
  } catch (error) {
    console.error(error && error.stack ? error.stack : String(error));
    app.exit(1);
  }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 150_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-8000));
    const line = output.split(/\r?\n/).find((entry) => entry.startsWith("MAIN_HANDOFF_SETTINGS_PROBE "));
    assert.ok(line, output.slice(-8000));
    const report = JSON.parse(line.slice("MAIN_HANDOFF_SETTINGS_PROBE ".length));
    assert.equal(report.passed, true);
    assert.ok(report.results.screenshotBytes > 1000, "the rendered settings rows painted a real frame");
    assert.equal(report.results.toPercent.save.mainSelfHandoff.value, 80);
    assert.equal(report.results.reload.persisted.mainSelfHandoff.kind, "context-percent");
    assert.equal(report.results.reload.persisted.subagentSelfHandoff.kind, "tool-calls");
    console.log("MAIN_HANDOFF_SETTINGS_METRICS " + JSON.stringify(report.results));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
