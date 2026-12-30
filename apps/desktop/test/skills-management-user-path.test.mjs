/**
 * Isolated Electron user path for Skills creation scope (flattened list).
 *
 * The page renders one flattened list — builtins, global documents, and the
 * selected project's own skills — with no Global/Project management mode.
 * The project picker supplies the context the global rows' switches write
 * per-project overrides against, and project rows toggle their own record.
 * Creating a skill opens the editor at Global (the former actual default,
 * which was the only reachable destination) with a Global / Project
 * selector matching the Agents sheet: Project names the project
 * snapshotted when the sheet opened, and switching the picker behind the
 * open sheet never retargets a create, a project-level edit, or its
 * Reveal. Editing reads the owning record — a global edit starts Enabled
 * at the global default, never a per-project override — and a save that
 * resolves after a picker switch still reports and closes only its own
 * sheet. Enabled is
 * a separate labeled control that only ever flipped `enabled`. Group
 * import buttons stay with their level groups, global-to-project moves
 * name an explicit destination, and market installs always land in Global.
 *
 * A second run boots the same fixture with an empty project list and no
 * workspace: the Project option is disabled there (with the reason noted),
 * and only an intentional global create may write.
 *
 * The fixture fakes only the external edge (`window.piDesktop.invoke`); the
 * page, its workflow hook, and the scope model are the real modules. Runs
 * only where the Electron binary is installed (skipped otherwise).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

/**
 * The Electron executable under test. Reusing a provisioned host binary by
 * absolute path keeps the worktree's own `node_modules` link tree untouched
 * (no shared writable install) while still driving this worktree's built
 * fixture in an isolated profile — never the user's running Desktop.
 */
function electronBinary() {
  const override = process.env.PI_DESKTOP_ELECTRON_BINARY;
  if (override) {
    if (!existsSync(override)) throw new Error("missing Electron override: " + override);
    return override;
  }
  return resolveElectronBinary(root).electronBinary;
}

let electronSkip = false;
if (process.platform === "linux" && !process.env.DISPLAY) {
  electronSkip = "Isolated Electron UI test requires a display";
} else {
  try {
    electronBinary();
  } catch {
    electronSkip = "Electron binary is not installed in this checkout";
  }
}

const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { AgentSkillsPage } from "../../apps/desktop/src/components/settings/AgentSkillsPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import "../../apps/desktop/src/styles/settings.css";

const PROJECT = "/workspace/acme";
const PROJECT_B = "/workspace/beta";
const apiCalls = [];
window.__apiCalls = apiCalls;
const host = {
  builtins: [{ id: "builtin-plan", name: "Plan", description: "Built-in planner", enabled: true }],
  globals: [
    { id: "standup", name: "Standup", description: "Daily notes", enabled: true, source: "custom" },
  ],
  projects: __HOST_PROJECTS__,
  projectSkills: {
    [PROJECT]: [
      { id: "acme-deploy", name: "Deploy", description: "Ship it", enabled: true, level: "project", projectPath: PROJECT, source: "custom" },
    ],
    [PROJECT_B]: [
      { id: "beta-deploy", name: "BetaDeploy", description: "Ship beta", enabled: true, level: "project", projectPath: PROJECT_B, source: "custom" },
    ],
  },
  overrides: {},
};

function globalWithContext(skill, projectPath) {
  const stored = (host.overrides[projectPath] ?? {})[skill.id];
  if (stored === undefined) {
    return { ...skill, level: "global", enabledSource: "inherited", globalEnabled: skill.enabled };
  }
  return { ...skill, level: "global", enabled: stored, enabledSource: "override", globalEnabled: skill.enabled };
}

window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  async invoke(channel, ...args) {
    const input = args[0];
    apiCalls.push({ channel, input: JSON.parse(JSON.stringify(input ?? null)) });
    const ok = (data) => ({ ok: true, data });
    switch (channel) {
      case "pi-desktop/skill/builtin/list":
        return ok({ builtins: host.builtins });
      case "pi-desktop/skill/builtin/setEnabled": {
        const row = host.builtins.find((b) => b.id === input.id);
        if (row) row.enabled = input.enabled;
        return ok({ id: input.id, enabled: input.enabled });
      }
      case "pi-desktop/skill/list": {
        if (input?.level === "project") {
          return ok({ skills: host.projectSkills[input.projectPath] ?? [] });
        }
        if (input?.projectPath) {
          return ok({ skills: host.globals.map((s) => globalWithContext(s, input.projectPath)) });
        }
        return ok({ skills: host.globals.map((s) => ({ ...s })) });
      }
      case "pi-desktop/skill/setEnabled": {
        if (input.level === "global" && input.projectPath) {
          const base = host.globals.find((s) => s.id === input.id);
          if (!base) throw new Error("unknown global " + input.id);
          // Faithful host prune: an override equal to the global default is not stored.
          host.overrides[input.projectPath] = host.overrides[input.projectPath] ?? {};
          if (input.enabled === base.enabled) delete host.overrides[input.projectPath][input.id];
          else host.overrides[input.projectPath][input.id] = input.enabled;
          return ok({ id: input.id, enabled: input.enabled });
        }
        const list = input.level === "project"
          ? (host.projectSkills[input.projectPath] ?? [])
          : host.globals;
        const row = list.find((s) => s.id === input.id);
        if (row) row.enabled = input.enabled;
        return ok({ id: input.id, enabled: input.enabled });
      }
      case "pi-desktop/skill/resetEnabled": {
        const bucket = host.overrides[input.projectPath] ?? {};
        delete bucket[input.id];
        return ok({ id: input.id });
      }
      case "pi-desktop/skill/create": {
        if (host.holdNextCreate) {
          host.holdNextCreate = false;
          await new Promise((resolve) => { host.releaseCreate = resolve; });
        }
        const record = {
          id: input.id ?? input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
          name: input.name, description: input.description, body: input.body,
          enabled: input.enabled ?? true, source: "custom",
          level: input.level, ...(input.projectPath ? { projectPath: input.projectPath } : {}),
        };
        if (input.level === "project" && input.projectPath) {
          host.projectSkills[input.projectPath] = host.projectSkills[input.projectPath] ?? [];
          host.projectSkills[input.projectPath].push(record);
        } else {
          host.globals.push(record);
        }
        return ok({ skill: record });
      }
      case "pi-desktop/skill/update": {
        const list = input.level === "project"
          ? (host.projectSkills[input.projectPath] ?? [])
          : host.globals;
        const row = list.find((s) => s.id === input.id);
        if (row) {
          row.name = input.name; row.description = input.description;
          if (typeof input.enabled === "boolean") row.enabled = input.enabled;
        }
        return ok({ skill: row ?? null });
      }
      case "pi-desktop/skill/read": {
        // Faithful to host-core find/list: a global read WITH a project
        // context folds that project's override into enabled; a
        // context-free global read returns the global default itself.
        let row = null;
        if (input?.level === "project") {
          row = (host.projectSkills[input.projectPath] ?? []).find((s2) => s2.id === input.id) ?? null;
        } else if (input?.level === "global" && input.projectPath) {
          const base = host.globals.find((s2) => s2.id === input.id);
          row = base ? globalWithContext(base, input.projectPath) : null;
        } else if (input?.level === "global") {
          const base = host.globals.find((s2) => s2.id === input.id);
          row = base ? { ...base } : null;
        } else {
          const all = [...host.globals, ...Object.values(host.projectSkills).flat()];
          row = all.find((s2) => s2.id === input.id) ?? null;
        }
        return ok({ skill: row, body: "# doc" });
      }
      case "pi-desktop/skill/remove": {
        if (input.level === "project" && input.projectPath) {
          host.projectSkills[input.projectPath] = (host.projectSkills[input.projectPath] ?? [])
            .filter((s) => s.id !== input.id);
        } else {
          host.globals = host.globals.filter((s) => s.id !== input.id);
        }
        return ok({});
      }
      case "pi-desktop/skill/transfer": {
        const fromList = input.from.level === "project"
          ? (host.projectSkills[input.from.projectPath] ?? [])
          : host.globals;
        const index = fromList.findIndex((s) => s.id === input.id);
        const [moved] = index === -1 ? [null] : fromList.splice(index, 1);
        if (!moved) throw new Error("missing " + input.id);
        const arrived = { ...moved, level: input.to.level };
        if (input.to.projectPath) arrived.projectPath = input.to.projectPath;
        else delete arrived.projectPath;
        if (input.to.level === "project") {
          host.projectSkills[input.to.projectPath] = host.projectSkills[input.to.projectPath] ?? [];
          host.projectSkills[input.to.projectPath].push(arrived);
        } else {
          delete arrived.enabledSource; delete arrived.globalEnabled;
          host.globals.push(arrived);
        }
        return ok({ skill: arrived });
      }
      case "pi-desktop/skill/reveal":
        return ok({});
      case "pi-desktop/skill/import":
        return ok({ canceled: true });
      case "pi-desktop/skill/importScan":
        return ok({ candidates: [], sources: [] });
      case "pi-desktop/skill/importRun":
        return ok({ imported: [], skipped: [], failed: [] });
      case "pi-desktop/project/list":
        return ok({ projects: host.projects });
      case "pi-desktop/skill/market/search":
        return ok({
          entries: [{
            id: "market-probe", name: "Market Probe",
            description: "Installed from the market probe catalog",
            author: "probe", url: "https://example.invalid/skills/market-probe/SKILL.md",
            categories: ["docs"],
          }],
        });
      case "pi-desktop/skill/market/fetch":
        return ok({
          name: "Market Probe",
          description: "Installed from the market probe catalog",
          body: "# Market Probe body",
        });
      case "pi-desktop/settings/get":
        return ok({});
      default:
        throw new Error("Unexpected fixture IPC: " + channel);
    }
  },
};

await i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});
useAppStore.setState({ workspace: null });

function Harness() {
  return React.createElement(AgentSkillsPage);
}
const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(Harness)));

const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); }
async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await settle();
    try {
      const value = predicate();
      if (value) return value;
    } catch { /* keep polling */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(message);
}
const calls = (channel) => apiCalls.filter((c) => c.channel === channel);
const skillLists = () => calls("pi-desktop/skill/list");
function buttonByText(text) {
  return [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
}
function radioByText(text) {
  return [...document.querySelectorAll('[role="radio"]')]
    .find((r) => r.textContent.replace(/\d+$/, "").trim() === text);
}
function toggleFor(name) {
  return document.querySelector('button[role="switch"][aria-label="Toggle ' + name + '"]');
}
function setNativeValue(el, value) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
function dialog() { return document.querySelector('[role="dialog"]'); }
function dialogRadio(text) {
  return [...dialog().querySelectorAll('[role="radio"]')]
    .find((r) => r.textContent.trim() === text);
}
function fillEditor(name, description) {
  setNativeValue(dialog().querySelector('input[placeholder="Release notes"]'), name);
  setNativeValue(dialog().querySelector("textarea"), description);
  setNativeValue(dialog().querySelector("textarea#skill-body"), "# Body for " + name);
}
function saveDialog() {
  return [...dialog().querySelectorAll("button")].find((b) => b.textContent.trim() === "Save");
}
async function pickProject(name) {
  const trigger = document.querySelector('.agent-capability-project-picker [aria-label="Select project"]');
  trigger.scrollIntoView({ block: "center" });
  flushSync(() => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    trigger.click();
  });
  await settle();
  const samples = [];
  let found = false;
  for (let i = 0; i < 40 && !found; i += 1) {
    const n = document.querySelectorAll(".settings-menu-select-menu [role='option']").length;
    samples.push(n + "/" + document.querySelectorAll(".settings-menu-select-menu").length
      + "/" + document.querySelectorAll("[role='option']").length);
    found = n > 0;
    if (!found) { await settle(); await new Promise((r) => setTimeout(r, 50)); }
  }
  if (!found) {
    throw new Error("project options never opened; expanded=" + trigger.getAttribute("aria-expanded")
      + " samples=" + samples.join(",")
      + " menuhtml=" + (document.querySelector(".settings-menu-select-menu")?.outerHTML?.slice(0, 800) ?? "none"));
  }
  const option = [...document.querySelectorAll(".settings-menu-select-menu [role='option']")]
    .find((b) => b.textContent.trim() === name);
  flushSync(() => option.click());
  await settle();
}

window.skillsProbe = async () => {
  const out = {};
  await waitFor(() => document.body.innerText.includes("Standup") && document.body.innerText.includes("Plan"), "initial rows never rendered");

  // 1) Flattened list: the picker is always present, project rows render
  // for the resolved project, and the global query carries its context.
  out.pickerAlwaysShown = Boolean(document.querySelector(".agent-capability-project-picker"));
  out.builtinVisible = document.body.innerText.includes("Plan");
  await waitFor(() => document.body.innerText.includes("Deploy"), "project rows never rendered");
  out.projectRowsShown = true;
  const projectQuery = skillLists().find((c) => c.input?.level === "project");
  out.projectListScoped = projectQuery?.input?.projectPath === PROJECT;
  const contextQuery = [...skillLists()].reverse().find((c) => c.input?.level === "global");
  out.contextQueryScoped = contextQuery?.input?.projectPath === PROJECT;

  // 2) Toggling the global row writes only the project override; the
  // global default is untouched and the row reads overridden.
  flushSync(() => toggleFor("Standup").click());
  await waitFor(() => calls("pi-desktop/skill/setEnabled").length > 0
    && calls("pi-desktop/skill/setEnabled").at(-1).input.enabled === false, "override toggle never fired");
  const overrideSet = calls("pi-desktop/skill/setEnabled").at(-1);
  out.overrideToggleScoped = overrideSet.input.id === "standup" && overrideSet.input.enabled === false
    && overrideSet.input.level === "global" && overrideSet.input.projectPath === PROJECT;
  out.globalDefaultUntouched = host.globals.find((s) => s.id === "standup").enabled === true;

  // 2b) Editing a global skill reads its GLOBAL record: with project A's
  // override switched off above, the editor's Enabled control starts at
  // the global default (on), and a body-only save writes enabled=true to
  // the global record while the project override stays off.
  await waitFor(() => {
    const pencil = document.querySelector('button[aria-label="Actions for Standup"]');
    return pencil && !pencil.disabled;
  }, "standup edit pencil never enabled");
  flushSync(() => document.querySelector('button[aria-label="Actions for Standup"]').click());
  await waitFor(() => dialog(), "global editor never opened");
  out.globalEditShowsGlobalDefault = dialog()
    .querySelector('button[role="switch"][aria-label="Enable capability"]')
    ?.getAttribute("aria-checked") === "true";
  setNativeValue(dialog().querySelector("textarea"), "Daily notes (edited)");
  flushSync(() => saveDialog().click());
  await waitFor(() => !dialog(), "global edit never saved");
  const globalUpdate = calls("pi-desktop/skill/update").at(-1);
  out.globalEditPreservesDefault = globalUpdate.input.id === "standup"
    && globalUpdate.input.level === "global" && !("projectPath" in globalUpdate.input)
    && globalUpdate.input.enabled === true
    && host.globals.find((s) => s.id === "standup").enabled === true;
  out.globalEditKeepsOverride = toggleFor("Standup")?.getAttribute("aria-checked") === "false";

  // 3) Create opens at Global (the former actual default): the selector is
  // visible with Global checked, the target names Global, Enabled is its
  // own labeled control, and saving disabled writes a disabled GLOBAL skill.
  flushSync(() => buttonByText("New").click());
  await waitFor(() => dialog(), "editor never opened");
  out.createOpensGlobal = dialogRadio("Global")?.getAttribute("aria-checked") === "true"
    && dialog().textContent.includes("New skill · Global");
  out.enabledLabeled = dialog().textContent.includes("Enabled")
    && Boolean(dialog().querySelector('button[role="switch"][aria-label="Enable capability"]'));
  flushSync(() => dialog().querySelector('button[role="switch"][aria-label="Enable capability"]').click());
  fillEditor("Global Probe", "Created at global scope.");
  flushSync(() => saveDialog().click());
  await waitFor(() => !dialog() && document.body.innerText.includes("Global Probe"), "global skill never listed");
  const globalCreate = calls("pi-desktop/skill/create").at(-1);
  out.createGlobalDisabled = globalCreate.input.level === "global"
    && !("projectPath" in globalCreate.input) && globalCreate.input.enabled === false
    && globalCreate.input.scope?.mode === "global";

  // 4) Switching the selector to Project names the snapshotted project and
  // writes there, enabled.
  flushSync(() => buttonByText("New").click());
  await waitFor(() => dialog(), "editor never reopened");
  flushSync(() => dialogRadio("Project").click());
  await waitFor(() => dialog().textContent.includes("New skill · acme"), "project target never named");
  out.createProjectNamed = dialogRadio("Project")?.getAttribute("aria-checked") === "true";
  fillEditor("Project Probe", "Created at project scope.");
  flushSync(() => saveDialog().click());
  await waitFor(() => !dialog() && document.body.innerText.includes("Project Probe"), "project skill never listed");
  const projectCreate = calls("pi-desktop/skill/create").at(-1);
  out.createProjectEnabled = projectCreate.input.level === "project"
    && projectCreate.input.projectPath === PROJECT && projectCreate.input.enabled === true
    && projectCreate.input.scope?.mode === "projects"
    && projectCreate.input.scope?.projects?.[0] === PROJECT;

  // 5) Switching the page picker behind an open create sheet does not
  // retarget it: the snapshot project (acme) still receives the skill.
  flushSync(() => buttonByText("New").click());
  await waitFor(() => dialog(), "create sheet never reopened for snapshot check");
  flushSync(() => dialogRadio("Project").click());
  await waitFor(() => dialog().textContent.includes("New skill · acme"), "snapshot target never named");
  await pickProject("beta");
  await waitFor(() => document.body.innerText.includes("BetaDeploy"), "beta rows never rendered");
  out.snapshotNameKept = dialog().textContent.includes("New skill · acme");
  fillEditor("Snapshot Probe", "Created into the snapshot project.");
  flushSync(() => saveDialog().click());
  await waitFor(() => !dialog(), "snapshot create never saved");
  const snapshotCreate = calls("pi-desktop/skill/create").at(-1);
  out.createUsesSnapshot = snapshotCreate.input.level === "project"
    && snapshotCreate.input.projectPath === PROJECT;
  // Restore the acme context for the remaining steps.
  await pickProject("acme");
  await waitFor(() => document.body.innerText.includes("Deploy"), "acme rows never restored");

  // 5b) A save that resolves after a picker switch still reports and
  // closes ONLY its own sheet: the held create lands in snapshot acme,
  // exactly one create fires, and the sheet does not stay open inviting a
  // duplicate save.
  host.holdNextCreate = true;
  flushSync(() => buttonByText("New").click());
  await waitFor(() => dialog(), "pending create sheet never opened");
  flushSync(() => dialogRadio("Project").click());
  await waitFor(() => dialog().textContent.includes("New skill · acme"), "pending target never named");
  fillEditor("Pending Probe", "Created after a scope switch.");
  flushSync(() => saveDialog().click());
  await waitFor(() => host.releaseCreate, "create never held");
  await pickProject("beta");
  await waitFor(() => document.body.innerText.includes("BetaDeploy"), "beta rows never rendered during pending save");
  host.releaseCreate();
  host.releaseCreate = null;
  let pendingClosed = false;
  for (let attempt = 0; attempt < 40 && !pendingClosed; attempt += 1) {
    pendingClosed = !dialog();
    if (!pendingClosed) { await settle(); await new Promise((r) => setTimeout(r, 50)); }
  }
  const pendingCreates = calls("pi-desktop/skill/create").filter((c) => c.input.name === "Pending Probe");
  out.pendingSaveReportsAndCloses = pendingClosed && pendingCreates.length === 1
    && pendingCreates[0].input.level === "project"
    && pendingCreates[0].input.projectPath === PROJECT;
  if (!pendingClosed) {
    const cancel = [...dialog().querySelectorAll("button")].find((b) => b.textContent.trim() === "Cancel");
    flushSync(() => cancel.click());
    await waitFor(() => !dialog(), "stuck editor never cancelled");
  }
  await pickProject("acme");
  await waitFor(() => document.body.innerText.includes("Deploy"), "acme rows never restored after pending save");

  // 6) Editing a project skill shows no selector, names its snapshot
  // project, and a picker switch behind the sheet cannot retarget the
  // update to the other project.
  // The edit pencil and the row menu share the row's accessible name; the
  // pencil is the first of the pair in the row.
  const deployEdit = document.querySelector('button[aria-label="Actions for Deploy"]');
  flushSync(() => deployEdit.click());
  await waitFor(() => dialog(), "project editor never opened");
  out.editHasNoSelector = !dialog().querySelector('[role="radiogroup"]')
    && dialog().textContent.includes("acme");
  await pickProject("beta");
  await waitFor(() => document.body.innerText.includes("BetaDeploy"), "beta rows never rendered for edit check");
  out.editSnapshotKept = dialog().textContent.includes("acme");
  const editorReveal = [...dialog().querySelectorAll("button")]
    .find((b) => b.textContent.trim() === "Show in folder");
  flushSync(() => editorReveal.click());
  await waitFor(() => calls("pi-desktop/skill/reveal").length > 0, "editor reveal never fired");
  const revealCall = calls("pi-desktop/skill/reveal").at(-1);
  out.editRevealUsesSnapshot = revealCall.input.id === "acme-deploy"
    && revealCall.input.level === "project" && revealCall.input.projectPath === PROJECT;
  setNativeValue(dialog().querySelector("textarea"), "Ship it (edited)");
  flushSync(() => saveDialog().click());
  await waitFor(() => !dialog(), "project edit never saved");
  const update = calls("pi-desktop/skill/update").at(-1);
  out.editUsesSnapshot = update.input.level === "project" && update.input.projectPath === PROJECT;
  await pickProject("acme");
  await waitFor(() => document.body.innerText.includes("Deploy"), "acme rows never restored after edit");

  // 7) Group import buttons keep their level targets.
  const projectImport = [...document.querySelectorAll("button")]
    .find((b) => b.getAttribute("aria-label") === "Import into project" && b.textContent.includes("Import file"));
  flushSync(() => projectImport.click());
  await waitFor(() => calls("pi-desktop/skill/import").length > 0, "project import never fired");
  const projectImportCall = calls("pi-desktop/skill/import").at(-1);
  out.importTargetsProject = projectImportCall.input.level === "project"
    && projectImportCall.input.projectPath === PROJECT && projectImportCall.input.sourceKind === "file";
  const globalImport = [...document.querySelectorAll("button")]
    .find((b) => b.getAttribute("aria-label") === "Import into global" && b.textContent.includes("Import file"));
  flushSync(() => globalImport.click());
  await waitFor(() => calls("pi-desktop/skill/import").length > 1, "global import never fired");
  const globalImportCall = calls("pi-desktop/skill/import").at(-1);
  out.importTargetsGlobal = globalImportCall.input.level === "global"
    && !("projectPath" in globalImportCall.input);

  // 8) A global row moves only into an explicitly chosen project.
  const standupMenu = document.querySelector('.agent-capability-menu-wrap button[aria-label="Actions for Standup"]');
  if (!standupMenu) throw new Error("standup row menu missing");
  flushSync(() => standupMenu.click());
  await waitFor(() => buttonByText("Move to project…"), "move item never appeared");
  flushSync(() => buttonByText("Move to project…").click());
  await waitFor(() => document.body.innerText.includes("Move Standup to a project"), "move dialog never opened");
  out.moveNeedsExplicitDestination = [...document.querySelectorAll("button")]
    .some((b) => b.textContent.trim() === "Move" && b.disabled);
  const destTrigger = document.querySelector('.agent-capability-move-picker [aria-label="Destination project"]');
  destTrigger.scrollIntoView({ block: "center" });
  flushSync(() => {
    destTrigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    destTrigger.click();
  });
  await settle();
  let destFound = false;
  for (let i = 0; i < 40 && !destFound; i += 1) {
    destFound = document.querySelectorAll(".settings-menu-select-menu [role='option']").length > 0;
    if (!destFound) { await settle(); await new Promise((r) => setTimeout(r, 50)); }
  }
  if (!destFound) throw new Error("destinations never opened; expanded=" + destTrigger.getAttribute("aria-expanded"));
  const destOption = [...document.querySelectorAll(".settings-menu-select-menu [role='option']")]
    .find((b) => b.textContent.trim() === "acme");
  flushSync(() => destOption.click());
  flushSync(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Move" && !b.disabled).click());
  await waitFor(() => !document.body.innerText.includes("Move Standup to a project"), "move dialog never closed");
  const transfer = calls("pi-desktop/skill/transfer").at(-1);
  out.moveTargetsExplicitProject = transfer.input.id === "standup"
    && transfer.input.from.level === "global"
    && transfer.input.to.level === "project" && transfer.input.to.projectPath === PROJECT;

  // 9) Market installs always land in Global, even with a project selected:
  // the page pins the panel to level="global", the sheet names the global
  // store, and the create write carries no projectPath.
  flushSync(() => buttonByText("Market").click());
  await waitFor(() => [...document.querySelectorAll(".sklm-card")]
    .some((c) => c.textContent.includes("Market Probe")), "market entry never rendered");
  const marketCard = [...document.querySelectorAll(".sklm-card")]
    .find((c) => c.textContent.includes("Market Probe"));
  const marketOpen = [...marketCard.querySelectorAll("button")]
    .find((b) => b.textContent.trim() === "Install");
  flushSync(() => marketOpen.click());
  await waitFor(() => dialog() && dialog().textContent.includes("# Market Probe body"), "market preview never loaded");
  out.marketDestinationGlobal = dialog().textContent.includes("Will install to the global skill store.");
  const marketInstall = [...dialog().querySelectorAll("button")]
    .find((b) => b.textContent.trim() === "Install");
  await waitFor(() => !marketInstall.disabled, "market install never enabled");
  flushSync(() => marketInstall.click());
  await waitFor(() => !document.querySelector(".sklm-card") && document.body.innerText.includes("Market Probe"), "market skill never listed after install");
  const marketCreate = calls("pi-desktop/skill/create").at(-1);
  out.marketInstallLandsGlobal = marketCreate.input.id === "market-probe"
    && marketCreate.input.level === "global" && !("projectPath" in marketCreate.input)
    && marketCreate.input.enabled === true && marketCreate.input.scope?.mode === "global";

  return out;
};

window.skillsEmptyProbe = async () => {
  const out = {};
  await waitFor(() => document.body.innerText.includes("Standup") && document.body.innerText.includes("Plan"), "global rows never rendered without projects");
  out.noProjectRows = !document.body.innerText.includes("Deploy");
  const globalQuery = [...skillLists()].reverse().find((c) => c.input?.level === "global");
  out.globalQueryUnscoped = Boolean(globalQuery) && !globalQuery.input?.projectPath;
  out.noProjectListCall = !skillLists().some((c) => c.input?.level === "project");

  // No project is selected and there is no workspace: create still opens
  // at Global, but the Project option is explicitly disabled with the
  // reason noted — attempting it cannot silently become a global (or a
  // hidden-workspace) write.
  flushSync(() => buttonByText("New").click());
  await waitFor(() => dialog(), "editor never opened without projects");
  out.createOpensGlobalNoProject = dialogRadio("Global")?.getAttribute("aria-checked") === "true";
  out.projectOptionDisabled = dialogRadio("Project")?.disabled === true;
  out.projectUnavailableExplained = dialog().textContent.includes("Select a project above to create a project skill.");
  const createsBefore = calls("pi-desktop/skill/create").length;
  flushSync(() => dialogRadio("Project").click());
  await settle();
  out.attemptedProjectStaysGlobal = dialogRadio("Global")?.getAttribute("aria-checked") === "true"
    && dialogRadio("Project")?.getAttribute("aria-checked") === "false"
    && calls("pi-desktop/skill/create").length === createsBefore;
  fillEditor("No Project Probe", "Created globally with no project.");
  out.intentionalGlobalSaveEnabled = !saveDialog().disabled;
  flushSync(() => saveDialog().click());
  await waitFor(() => !dialog() && document.body.innerText.includes("No Project Probe"), "intentional global skill never listed");
  const creates = calls("pi-desktop/skill/create");
  const create = creates.at(-1);
  out.intentionalGlobalCreate = creates.length === createsBefore + 1
    && create.input.level === "global" && !("projectPath" in create.input)
    && create.input.enabled === true && create.input.scope?.mode === "global";
  out.noSilentProjectFallback = creates.every((c) => c.input.level === "global" && !("projectPath" in c.input));
  return out;
};
`;

test("skills create Global/Project selector, snapshot writes, and flattened destinations", {
  timeout: 240_000,
  skip: electronSkip,
}, async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.skills-management-ui-"));
  try {
    async function runOnce(projects, probeName, marker) {
      const contents = fixtureSource.replace("__HOST_PROJECTS__", JSON.stringify(projects));
      assert(!contents.includes("__HOST_PROJECTS__"), "project list injection missed its placeholder");
      await build({
        stdin: {
          contents,
        resolveDir: join(root, "scripts", "e2e"),
        sourcefile: join(root, "scripts", "e2e", "skills-management.jsx"),
        loader: "tsx",
      },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(
      join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'unsafe-inline\'"><body><div id="root"></div><script type="module" src="renderer.js"></script>',
    );
    const evidenceDir = process.env.PI_SKILLS_UX_EVIDENCE_DIR ?? null;
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const evidenceDir = ${JSON.stringify(evidenceDir)};
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 850,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    // Hidden on purpose: the probe reads DOM state and backgroundThrottling
    // is off. (It fails with "Illegal invocation" in this environment with
    // or without a visible window, so visibility is not what it needs.)
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.${probeName}()");
    console.log("${marker} " + JSON.stringify(result));
    async function shotReady(expression, timeoutMs) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const ready = await win.webContents.executeJavaScript(expression).catch(() => false);
        if (ready) return;
        if (Date.now() > end) throw new Error("evidence not ready: " + expression);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (evidenceDir && "${probeName}" === "skillsProbe") {
      fs.mkdirSync(evidenceDir, { recursive: true });
      await win.loadFile(path.join(__dirname, "index.html"));
      await shotReady("document.body.innerText.includes('Standup')", 30000);
      fs.writeFileSync(path.join(evidenceDir, "skills-global.png"), (await win.webContents.capturePage()).toPNG());
      await shotReady("document.body.innerText.includes('Deploy')", 30000);
      fs.writeFileSync(path.join(evidenceDir, "skills-project.png"), (await win.webContents.capturePage()).toPNG());
    }
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`,
    );

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary(), [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 100_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
      assert.equal(code, 0, output.slice(-6000));
      const line = output.split(/\r?\n/).find((item) => item.startsWith(marker + " "));
      assert(line, output.slice(-6000));
      return JSON.parse(line.slice(marker.length + 1));
    }

    const result = await runOnce(
      [{ path: "/workspace/acme", name: "acme" }, { path: "/workspace/beta", name: "beta" }],
      "skillsProbe",
      "SKILLS_MANAGEMENT_PROBE",
    );
    assert.deepEqual(result, {
      pickerAlwaysShown: true,
      builtinVisible: true,
      projectRowsShown: true,
      projectListScoped: true,
      contextQueryScoped: true,
      overrideToggleScoped: true,
      globalDefaultUntouched: true,
      createOpensGlobal: true,
      enabledLabeled: true,
      createGlobalDisabled: true,
      createProjectNamed: true,
      createProjectEnabled: true,
      snapshotNameKept: true,
      createUsesSnapshot: true,
      editHasNoSelector: true,
      editSnapshotKept: true,
      editUsesSnapshot: true,
      importTargetsProject: true,
      importTargetsGlobal: true,
      moveNeedsExplicitDestination: true,
      moveTargetsExplicitProject: true,
      globalEditShowsGlobalDefault: true,
      globalEditPreservesDefault: true,
      globalEditKeepsOverride: true,
      pendingSaveReportsAndCloses: true,
      editRevealUsesSnapshot: true,
      marketDestinationGlobal: true,
      marketInstallLandsGlobal: true,
    });

    const emptyResult = await runOnce([], "skillsEmptyProbe", "SKILLS_EMPTY_PROBE");
    assert.deepEqual(emptyResult, {
      noProjectRows: true,
      globalQueryUnscoped: true,
      noProjectListCall: true,
      createOpensGlobalNoProject: true,
      projectOptionDisabled: true,
      projectUnavailableExplained: true,
      attemptedProjectStaysGlobal: true,
      intentionalGlobalSaveEnabled: true,
      intentionalGlobalCreate: true,
      noSilentProjectFallback: true,
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
