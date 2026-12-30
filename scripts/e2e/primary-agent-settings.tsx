/**
 * Real Primary-agent settings UI, with only the host IPC boundary as a
 * fixture. Covers the final contract end to end:
 *
 * - explicit global catalog while a project is open, localized builtin label,
 *   and an explicit default that clears remembered picks without rewriting
 *   existing sessions;
 * - Name / ID / Description / Body order with stable `label[for]` ids,
 *   accessible scope, and each invalid field announced outside its label;
 * - an external ID-only document that stays unnamed on load, body-only and
 *   reversible ID saves, explicit name writes/clears, and user-input-only
 *   bidirectional suggestions with a dirty peer lock;
 * - inline same-scope and host-side duplicate failures that keep the sheet
 *   open, while a cross-scope id succeeds;
 * - capability state: disabled rows stay visible in Settings but leave the
 *   mounted active picker, a failed toggle rolls back, toggling a project
 *   override back to the global value clears it, and global/project move
 *   menus use the shared vocabulary;
 * - stale reads, null update answers, and refused deletes remain failures.
 */
import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { AgentAgentsPage } from "../../apps/desktop/src/components/settings/AgentAgentsPage";
import { AgentSkillsPage } from "../../apps/desktop/src/components/settings/AgentSkillsPage";
import { DefaultAgentRow } from "../../apps/desktop/src/components/settings/DefaultAgentRow";
import { ComposerAgentPicker } from "../../apps/desktop/src/features/chat/composer/ComposerAgentPicker";
import { preferredAgentId as preferredPrimaryAgentId } from "../../apps/desktop/src/lib/agent-preferences";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

declare global {
  var primaryAgentSettingsProbe: () => Promise<unknown>;
  var fixtureSwitchProject: (path: string) => Promise<void>;
}

const PROJECT_A = "/fixture/project-a";
const PROJECT_B = "/fixture/project-b";

type AgentRecord = {
  id: string;
  name?: string;
  scope: string;
  projectPath?: string;
  enabled?: boolean;
  description: string;
  prompt: string;
  source?: { scope: string; path: string };
};

type SkillRecord = {
  id: string;
  name: string;
  scope: string;
  projectPath?: string;
  enabled?: boolean;
  description: string;
  body: string;
};

type FixtureState = {
  requests: {
    catalog: Record<string, unknown>[];
    create: Record<string, unknown>[];
    update: Record<string, unknown>[];
    remove: Record<string, unknown>[];
    reveal: Record<string, unknown>[];
    setEnabled: Record<string, unknown>[];
    resetEnabled: Record<string, unknown>[];
    transfer: Record<string, unknown>[];
  };
  records: { global: AgentRecord[]; projects: Record<string, AgentRecord[]> };
  overrides: Record<string, Record<string, boolean>>;
  skillRequests: Record<string, Record<string, unknown>[]>;
  skillRecords: { global: SkillRecord[]; projects: Record<string, SkillRecord[]> };
  skillOverrides: Record<string, Record<string, boolean>>;
};

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: en } }, initImmediate: false });
const t = i18n.t.bind(i18n);
useAppStore.setState({
  sessions: [
    {
      id: "existing-session",
      title: "Existing session",
      projectPath: PROJECT_A,
      agentId: "default",
      source: "pi-native",
      createdAt: 0,
      updatedAt: 0,
    },
  ],
  settings: { defaultAgentId: "default", defaultMode: "default" },
  lastPrimaryAgentId: "default",
  toasts: [],
  openProjectPaths: [PROJECT_A, PROJECT_B],
  projectMeta: {
    [PROJECT_A]: { name: "Project A", primaryAgentId: "code-reviewer" },
  },
  runningSessions: { background: false },
} as never);
useAppStore.setState({ workspace: { path: PROJECT_A } } as never);

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <aside className="fixture-controls">
      <strong>Primary-agent settings regression</strong>
      <small>Real settings + picker UI · mocked host IPC boundary</small>
    </aside>
    <main className="fixture-page">
      <section id="primary-agents">
        <AgentAgentsPage />
      </section>
      <section id="default-agent">
        <DefaultAgentRow
          settings={{ defaultAgentId: "default" } as never}
          saveSettings={async (patch) => {
            const settings = { ...useAppStore.getState().settings, ...patch };
            useAppStore.setState({ settings } as never);
          }}
        />
      </section>
      <section id="skills">
        <AgentSkillsPage />
      </section>
      <section id="composer-agent">
        <ComposerAgentPicker
          t={t as never}
          agentId="planner"
          projectPath={PROJECT_A}
          controlsBlocked={false}
          thinkingLevel="medium" as never
          configureActiveSession={async () => ({ ok: true })}
          showToast={() => undefined}
          onCloseOtherMenus={() => undefined}
        />
      </section>
    </main>
  </I18nextProvider>,
);

async function until<T>(read: () => T | null | false, label: string): Promise<T> {
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(requestAnimationFrame);
  }
  throw new Error(`Timed out: ${label}`);
}

async function untilAsync<T>(read: () => Promise<T | null | false>, label: string): Promise<T> {
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise(requestAnimationFrame);
  }
  throw new Error(`Timed out: ${label}`);
}

const tick = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

/** Anchored menus close when their trigger is outside the viewport. */
async function reveal(element: HTMLElement) {
  element.scrollIntoView({ block: "center", inline: "nearest" });
  await tick();
  return element;
}

function button(label: string) {
  return (
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) =>
        node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
    ) ?? null
  );
}

async function click(label: string) {
  const target = await reveal(await until(() => button(label), label));
  target.click();
  await tick();
}

function sheetButton(label: string) {
  return (
    [...document.querySelectorAll<HTMLButtonElement>(".ext-sheet-actions button")].find(
      (node) => node.textContent?.trim() === label,
    ) ?? null
  );
}

async function clickSheet(label: string) {
  if (label === "Save") useAppStore.setState({ toasts: [] });
  (await until(() => sheetButton(label), `sheet button ${label}`)).click();
  await tick();
}

function row(name: string) {
  return (
    [...document.querySelectorAll<HTMLElement>(".agent-capability-row")].find(
      (node) =>
        node.querySelector(".agent-capability-name")?.textContent?.trim() === name,
    ) ?? null
  );
}

async function rowNamed(name: string) {
  return reveal(await until(() => row(name), `row ${name}`));
}

function skillRow(name: string) {
  return (
    [...document.querySelectorAll<HTMLElement>("#skills .agent-capability-row")].find(
      (node) => node.querySelector(".agent-capability-name")?.textContent?.trim() === name,
    ) ?? null
  );
}

async function skillRowNamed(name: string) {
  return reveal(await until(() => skillRow(name), `skills row ${name}`));
}

async function openSkillRowEditor(name: string) {
  const target = await skillRowNamed(name);
  const edit = target.querySelector<HTMLButtonElement>("button[aria-label^='Actions for ']");
  if (!edit) throw new Error(`no edit button on skill ${name}`);
  edit.click();
  await until(() => skillSheetOpen(), `skill sheet for ${name}`);
  await tick();
}

async function openSkillRowMenu(name: string) {
  await closeMenus();
  const target = await skillRowNamed(name);
  const trigger = target.querySelector<HTMLButtonElement>(
    "button[aria-haspopup='menu'][aria-label^='Actions for ']",
  );
  if (!trigger) throw new Error(`no row menu on skill ${name}`);
  trigger.click();
  await until(
    () => document.querySelector(".agent-capability-menu.is-open"),
    `skill row menu ${name}`,
  ).catch(() => {
    throw new Error(
      `skill menu missing: expanded=${trigger.getAttribute("aria-expanded")} ` +
        `labels=${[...target.querySelectorAll("button")].map((node) => node.getAttribute("aria-label")).join("|")}`,
    );
  });
  return [...document.querySelectorAll<HTMLButtonElement>(".agent-capability-menu [role='menuitem']")];
}

/** The flattened Skills list picks its project context in the toolbar picker. */
async function selectSkillsProject(label: string) {
  await closeMenus();
  const trigger = await reveal(
    await until(
      () =>
        document.querySelector<HTMLButtonElement>(
          "#skills button[aria-label='Select project']",
        ) ?? null,
      "skills project picker",
    ),
  );
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    const options = [
      ...document.querySelectorAll<HTMLButtonElement>(
        ".settings-menu-select-menu [role='option']",
      ),
    ];
    if (options.length > 0) {
      const option = options.find(
        (node) =>
          node.querySelector(".settings-menu-select-option-label")?.textContent?.trim() ===
          label,
      );
      if (!option) {
        throw new Error(
          `missing skills project ${label}: ${options.map((node) => node.textContent?.trim()).join(", ")}`,
        );
      }
      option.click();
      await tick();
      return;
    }
    await new Promise(requestAnimationFrame);
  }
  throw new Error("Timed out: skills project options");
}

async function openRowEditor(name: string, waitForSheet = true) {
  const target = await rowNamed(name);
  const edit = target.querySelector<HTMLButtonElement>("button[aria-label^='Edit ']");
  if (!edit) throw new Error(`no edit button on ${name}`);
  edit.click();
  if (waitForSheet) await until(() => sheetOpen(), `sheet for ${name}`);
  await tick();
}

function setValue(
  selector: string,
  value: string,
  prototype: typeof HTMLInputElement.prototype | typeof HTMLTextAreaElement.prototype,
) {
  const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!element) {
    throw new Error(`missing control ${selector}`);
  }
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  return element;
}

const setInput = (selector: string, value: string) =>
  setValue(selector, value, HTMLInputElement.prototype);
const setPrompt = (selector: string, value: string) =>
  setValue(selector, value, HTMLTextAreaElement.prototype);
type DescriptionMetrics = {
  tag: string;
  rows: number;
  height: number;
  minHeight: string;
  hasSharedClass: boolean;
};

function descriptionMetrics(selector: string): DescriptionMetrics {
  const element = document.querySelector<HTMLTextAreaElement>(selector);
  if (!element) throw new Error(`missing description ${selector}`);
  const height = Math.round(element.getBoundingClientRect().height * 10) / 10;
  return {
    tag: element.tagName,
    rows: element.rows,
    height,
    minHeight: getComputedStyle(element).minHeight,
    hasSharedClass: element.classList.contains("field-textarea"),
  };
}


const sheetOpen = () => Boolean(document.querySelector("#agent-sheet-title"));
const skillSheetOpen = () => Boolean(document.querySelector("#skill-sheet-title"));

async function sheetClosed() {
  await until(() => !sheetOpen(), "sheet closed");
}

const sheetName = () =>
  document.querySelector<HTMLInputElement>("#agent-name")?.value ?? null;
const sheetId = () =>
  document.querySelector<HTMLInputElement>("#agent-id")?.value ?? null;

function sheetFieldOrder() {
  return [...document.querySelectorAll<HTMLLabelElement>(".ext-sheet-body label[for]")].map(
    (node) => ({ text: node.textContent?.trim() ?? "", for: node.htmlFor }),
  );
}

async function skillSheetClosed() {
  await until(() => !skillSheetOpen(), "skill sheet closed");
}

function skillFieldOrder() {
  return [...document.querySelectorAll<HTMLLabelElement>(".ext-sheet-body label[for]")].map(
    (node) => ({ text: node.textContent?.trim() ?? "", for: node.htmlFor }),
  );
}

async function closeMenus() {
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
}

async function openRowMenu(name: string) {
  await closeMenus();
  const target = await rowNamed(name);
  const trigger = target.querySelector<HTMLButtonElement>(
    "button[aria-label^='Agent actions for ']",
  );
  if (!trigger) throw new Error(`no row menu on ${name}`);
  trigger.click();
  await until(
    () => document.querySelector(".agent-capability-menu.is-open"),
    `row menu ${name}`,
  );
  return [...document.querySelectorAll<HTMLButtonElement>(".agent-capability-menu [role='menuitem']")];
}

function menuLabels(items: readonly HTMLButtonElement[]) {
  return items.map((item) => item.textContent?.trim() ?? "");
}

async function clickMenuItem(label: string) {
  const items = await until(() => {
    const found = [
      ...document.querySelectorAll<HTMLButtonElement>(".agent-capability-menu [role='menuitem']"),
    ];
    return found.length > 0 ? found : null;
  }, `menu item ${label}`);
  const item = items.find((node) => node.textContent?.trim() === label);
  if (!item) throw new Error(`missing menu item ${label}`);
  item.click();
  await tick();
}

async function openDefaultAgentMenu() {
  await closeMenus();
  const trigger = await reveal(await until(
    () =>
      document.querySelector<HTMLButtonElement>(
        ".settings-default-agent-select button[aria-label='Default agent']",
      ),
    "default agent trigger",
  ));
  trigger.click();
  const found = await until(() => {
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    return options.length > 0 ? options : null;
  }, "default agent options").catch(() => {
    throw new Error(
      `default agent options missing: expanded=${trigger.getAttribute("aria-expanded")} ` +
        `disabled=${trigger.disabled} connected=${trigger.isConnected} ` +
        `options=${document.querySelectorAll('[role="option"]').length} ` +
        `defaultMenus=${document.querySelectorAll(".settings-default-agent-select").length} ` +
        `trigger=${trigger.outerHTML.slice(0, 240)}`,
    );
  });
  return found;
}

function optionLabels(options: readonly HTMLButtonElement[]) {
  return options.map(
    (option) => option.querySelector(".settings-menu-select-option-label")?.textContent?.trim() ?? "",
  );
}

async function chooseDefaultOption(label: string) {
  const options = await openDefaultAgentMenu();
  const option = options.find((item) => optionLabels([item])[0] === label);
  if (!option) throw new Error(`missing default option ${label}`);
  option.click();
  await tick();
}

async function openPickerMenu() {
  await closeMenus();
  const trigger = await reveal(await until(
    () =>
      document.querySelector<HTMLButtonElement>(
        '.composer-agent button[aria-label^="Select agent:"]',
      ),
    "composer agent trigger",
  ));
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    const options = [
      ...document.querySelectorAll<HTMLButtonElement>(".composer-agent-menu [role='menuitemradio']"),
    ];
    if (options.length > 0) return options;
    await new Promise(requestAnimationFrame);
  }
  throw new Error("Timed out: composer agent options");
}

function pickerLabels(options: readonly HTMLButtonElement[]) {
  return options.map(
    (option) => option.querySelector(".composer-agent-name")?.textContent?.trim() ?? "",
  );
}

async function clickScopeSegment(label: string) {
  const segment = await until(() => {
    const found = [
      ...document.querySelectorAll<HTMLButtonElement>('.ext-sheet-body .settings-segment button'),
    ].find((node) => node.textContent?.trim() === label);
    return found ?? null;
  }, `scope segment ${label}`);
  segment.click();
  await tick();
}

async function chooseMoveDestination(label: string) {
  const trigger = await until(
    () =>
      document.querySelector<HTMLButtonElement>(
        '.agent-capability-move-picker button[aria-label="Destination project"]',
      ),
    "move destination trigger",
  );
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    const found = [
      ...document.querySelectorAll<HTMLButtonElement>(".settings-menu-select-menu [role='option']"),
    ];
    if (found.length > 0) {
      const option = found.find((node) => node.textContent?.trim() === label);
      if (!option) throw new Error(`missing move destination ${label}: ${found.map((node) => node.textContent?.trim()).join(", ")}`);
      option.click();
      await tick();
      return;
    }
    await new Promise(requestAnimationFrame);
  }
  throw new Error("Timed out: move destinations");
}

const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

type FixtureBridge = {
  invoke: (
    channel: string,
    ...args: unknown[]
  ) => Promise<{ ok: boolean; data?: unknown; error?: { message: string } }>;
};

async function fixtureInvoke<T>(channel: string, payload?: unknown): Promise<T> {
  const bridge = (globalThis as unknown as { piDesktop?: FixtureBridge }).piDesktop;
  if (!bridge) throw new Error("fixture bridge missing");
  const result = await bridge.invoke(channel, payload);
  if (!result.ok || result.data === undefined) {
    throw new Error(result.error?.message ?? `fixture channel failed: ${channel}`);
  }
  return result.data as T;
}

const fixtureState = () => fixtureInvoke<FixtureState>("fixture/state");
const applyTrap = (patch: Record<string, unknown>) => fixtureInvoke("fixture/trap", patch);

const globalRecord = (state: FixtureState, id: string) =>
  state.records.global.find((agent) => agent.id === id);
const projectRecord = (state: FixtureState, projectPath: string, id: string) =>
  (state.records.projects[projectPath] ?? []).find((agent) => agent.id === id);
const skillGlobalRecord = (state: FixtureState, id: string) =>
  state.skillRecords.global.find((skill) => skill.id === id);
const skillProjectRecord = (state: FixtureState, projectPath: string, id: string) =>
  (state.skillRecords.projects[projectPath] ?? []).find((skill) => skill.id === id);

async function switchProject(path: string) {
  const before = (await fixtureState()).requests.catalog.length;
  useAppStore.setState({ workspace: { path } } as never);
  await untilAsync(
    () => fixtureState().then((value) => value.requests.catalog.length > before),
    `catalog reload for ${path}`,
  );
  await tick();
}
globalThis.fixtureSwitchProject = switchProject;

globalThis.primaryAgentSettingsProbe = async () => {
  try {
  const checks: Record<string, boolean> = {};
  const notes: Record<string, unknown> = {};
  const toasts = () => useAppStore.getState().toasts.map((toast) => ({ ...toast }));
  const clearToasts = () => useAppStore.setState({ toasts: [] });
  const waitToast = (variant: "success" | "error", label: string) =>
    until(() => toasts().find((toast) => toast.variant === variant), label);

  // --- builtin, provenance, and explicit global catalog --------------------
  await rowNamed("Default");
  await rowNamed("Global planner");
  await rowNamed("Project reviewer");
  const offRow = await rowNamed("Disabled agent");
  checks.builtinIsLocalizedDefault = Boolean(row("Default"));
  checks.disabledRowVisibleDimmed = offRow.classList.contains("is-off");

  let state = await fixtureState();
  let options = await openDefaultAgentMenu();
  const defaultLabels = optionLabels(options);
  notes.defaultLabels = defaultLabels;
  checks.defaultRowBuiltinAndGlobalOnly =
    defaultLabels.includes("Default") &&
    defaultLabels.includes("Global planner") &&
    !defaultLabels.includes("Project reviewer") &&
    !defaultLabels.includes("Disabled agent");
  checks.defaultRowAskedForGlobalExplicitly = state.requests.catalog.some(
    (request) => JSON.stringify(request) === JSON.stringify({ projectPath: null }),
  );
  await closeMenus();

  let pickerOptions = await openPickerMenu();
  notes.initialPickerLabels = pickerLabels(pickerOptions);
  checks.pickerInitiallyExcludesDisabled =
    pickerLabels(pickerOptions).includes("Default") &&
    !pickerLabels(pickerOptions).includes("Global planner") &&
    !pickerLabels(pickerOptions).includes("Disabled agent");
  await closeMenus();

  // --- explicit default wins over remembered picks -------------------------
  await chooseDefaultOption("Global planner");
  await until(
    () =>
      useAppStore.getState().settings?.defaultAgentId === "planner" &&
      useAppStore.getState().lastPrimaryAgentId === undefined,
    "explicit default applied",
  );
  const afterDefault = useAppStore.getState();
  notes.memoryAfterDefault = {
    lastPrimaryAgentId: afterDefault.lastPrimaryAgentId,
    projectMeta: afterDefault.projectMeta,
  };
  checks.explicitDefaultClearsRememberedPicks =
    afterDefault.lastPrimaryAgentId === undefined &&
    afterDefault.projectMeta[PROJECT_A]?.primaryAgentId === undefined &&
    afterDefault.projectMeta[PROJECT_A]?.name === "Project A";
  checks.explicitDefaultDirectsFutureSessions =
    preferredPrimaryAgentId(afterDefault, PROJECT_A) === "planner" &&
    preferredPrimaryAgentId(afterDefault, null) === "planner" &&
    preferredPrimaryAgentId(afterDefault, PROJECT_B) === "planner";
  checks.existingSessionAgentUntouched =
    afterDefault.sessions.find((session) => session.id === "existing-session")?.agentId ===
    "default";
  await closeMenus();

  // --- stale read cannot populate a newer editing context ------------------
  await applyTrap({ readDelay: { "global:planner": 140 } });
  await openRowEditor("Global planner", false);
  await openRowEditor("Project reviewer");
  await until(() => sheetName() === "Project reviewer", "newer sheet wins");
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 200));
  checks.staleReadDiscarded = sheetName() === "Project reviewer";
  checks.projectPickerDisabledWhileEditing = Boolean(
    document.querySelector<HTMLButtonElement>('button[aria-label="Project"]')?.disabled,
  );
  await applyTrap({ readDelay: {} });

  // --- rendered field order and accessible scope ---------------------------
  const editFields = sheetFieldOrder();
  notes.editFields = editFields;
  checks.editFieldOrder =
    JSON.stringify(editFields.map((field) => field.text)) ===
      JSON.stringify(["Name", "ID", "Description", "Body"]) &&
    JSON.stringify(editFields.map((field) => field.for)) ===
      JSON.stringify([
        "agent-name",
        "agent-id",
        "agent-description",
        "agent-prompt",
      ]);
  const agentDescription = descriptionMetrics("#agent-description");
  notes.agentDescription = agentDescription;
  checks.agentDescriptionMultilineSharedSize =
    agentDescription.tag === "TEXTAREA" &&
    agentDescription.rows === 2 &&
    agentDescription.hasSharedClass &&
    agentDescription.minHeight === "68px" &&
    agentDescription.height >= 66 &&
    agentDescription.height <= 70;

  const staticScope = document.querySelector<HTMLElement>(".ext-sheet-static");
  const scopeLabel = document.querySelector("#agent-scope-label");
  checks.editingScopeNamed = Boolean(
    staticScope &&
      scopeLabel &&
      document.getElementById(staticScope.getAttribute("aria-labelledby") ?? "") === scopeLabel,
  );

  // --- stored scope and captured project survive a mid-edit switch ---------
  clearToasts();
  setPrompt("#agent-prompt", "Edited project prompt");
  await globalThis.fixtureSwitchProject(PROJECT_B);
  await tick();
  await clickSheet("Save");
  await waitToast("success", "project save answer");
  checks.projectSaveToastedSuccess = toasts().some(
    (toast) => toast.variant === "success" && toast.message === "Saved code-reviewer",
  );
  checks.projectSaveHadNoError = !toasts().some((toast) => toast.variant === "error");
  if (sheetOpen()) await clickSheet("Cancel");
  await sheetClosed();
  state = await fixtureState();
  const scopeUpdate = state.requests.update.at(-1) as Record<string, unknown>;
  notes.scopeUpdate = scopeUpdate;
  checks.saveCarriedStoredScope = scopeUpdate?.targetId === "code-reviewer" && scopeUpdate?.scope === "project";
  checks.saveKeptCapturedProject = scopeUpdate?.projectPath === PROJECT_A;
  checks.saveKeptPrompt = scopeUpdate?.prompt === "Edited project prompt";
  checks.saveOmittedUntouchedName = !hasKey(scopeUpdate, "name");
  checks.globalRecordPreserved = globalRecord(state, "code-reviewer")?.prompt === "Global reviewer body";
  checks.projectRecordUpdated =
    projectRecord(state, PROJECT_A, "code-reviewer")?.prompt === "Edited project prompt";
  checks.otherProjectUntouched = (state.records.projects[PROJECT_B] ?? []).length === 0;
  await globalThis.fixtureSwitchProject(PROJECT_A);
  await until(() => row("Project reviewer"), "project A restored");

  // --- a null update answer is a failure, never a save ---------------------
  await rowNamed("Project reviewer");
  clearToasts();
  await applyTrap({ updateNullFor: "code-reviewer" });
  await openRowEditor("Project reviewer");
  setPrompt("#agent-prompt", "Should not persist");
  await clickSheet("Save");
  await waitToast("error", "null update answer");
  checks.nullUpdateIsError = toasts().some((toast) => toast.variant === "error");
  checks.nullUpdateHasNoSuccess = !toasts().some((toast) => toast.variant === "success");
  checks.nullUpdateToastLocalized = toasts().some(
    (toast) => toast.variant === "error" && toast.message === "This agent no longer exists.",
  );
  if (sheetOpen()) await clickSheet("Cancel");
  await sheetClosed();
  await applyTrap({ updateNullFor: null });

  // --- a refused delete is not announced as success ------------------------
  clearToasts();
  await applyTrap({ removeOk: false });
  await click("Agent actions for Project reviewer");
  await clickMenuItem("Delete");
  await clickMenuItem("Click again to delete");
  await waitToast("error", "remove failure toast");
  checks.removeFailureIsError = toasts().some((toast) => toast.variant === "error");
  checks.removeFailureHasNoSuccess = !toasts().some((toast) => toast.variant === "success");
  checks.removeFailureKeepsRow = Boolean(await rowNamed("Project reviewer"));
  await applyTrap({ removeOk: true });

  // A real delete keeps the same-id global definition.
  clearToasts();
  await click("Agent actions for Project reviewer");
  await clickMenuItem("Delete");
  await clickMenuItem("Click again to delete");
  await waitToast("success", "remove success toast");
  checks.removeSuccessToasted = toasts().some(
    (toast) => toast.variant === "success" && toast.message === "Deleted Project reviewer",
  );
  state = await fixtureState();
  const removeRequest = state.requests.remove.at(-1) as Record<string, unknown>;
  checks.removeCarriedScope =
    removeRequest?.scope === "project" && removeRequest?.projectPath === PROJECT_A;
  checks.globalRecordSurvivedRemove = Boolean(globalRecord(state, "code-reviewer"));
  checks.projectRecordRemoved = !projectRecord(state, PROJECT_A, "code-reviewer");

  // --- create sheet: rendered field order and the invalid fields -----------
  await globalThis.fixtureSwitchProject(PROJECT_B);
  await until(() => !row("Project reviewer"), "project B selected");
  await click("New agent");
  await until(() => sheetOpen(), "create sheet");
  const createFields = sheetFieldOrder();
  notes.createFields = createFields;
  checks.createFieldOrder =
    JSON.stringify(createFields.map((field) => field.text)) ===
      JSON.stringify(["Name", "ID", "Description", "Body"]) &&
    JSON.stringify(createFields.map((field) => field.for)) ===
      JSON.stringify([
        "agent-name",
        "agent-id",
        "agent-description",
        "agent-prompt",
      ]);
  checks.scopeGroupNamed = Boolean(
    document.querySelector('[role="group"][aria-label="Scope"]'),
  );
  await clickSheet("Save");
  const nameInput = document.querySelector<HTMLInputElement>("#agent-name");
  const idInput = document.querySelector<HTMLInputElement>("#agent-id");
  const idError = document.querySelector("#agent-id-error");
  checks.nameIsOptionalOnEmptySubmit = nameInput?.getAttribute("aria-invalid") !== "true";
  checks.idAriaInvalid = idInput?.getAttribute("aria-invalid") === "true";
  checks.idDescribedBy =
    idInput?.getAttribute("aria-describedby") === "agent-id-error" && Boolean(idError);
  checks.idErrorOutsideLabel = Boolean(idError) && !idError!.closest("label");
  // The agent sheet surfaces one draft error at a time: fixing the ID and
  // resubmitting surfaces the empty-prompt error on the same terms.
  setInput("#agent-id", "prompt-error-probe");
  await clickSheet("Save");
  await until(() => document.querySelector("#agent-prompt-error"), "prompt error");
  const promptInput = document.querySelector<HTMLTextAreaElement>("#agent-prompt");
  const bodyError = document.querySelector("#agent-prompt-error");
  checks.promptAriaInvalid = promptInput?.getAttribute("aria-invalid") === "true";
  checks.promptDescribedBy =
    promptInput?.getAttribute("aria-describedby") === "agent-prompt-error" &&
    Boolean(bodyError);
  checks.promptErrorOutsideLabel = Boolean(bodyError) && !bodyError!.closest("label");
  checks.errorsOutsideLabels =
    checks.idErrorOutsideLabel && checks.promptErrorOutsideLabel;
  await clickSheet("Cancel");
  await sheetClosed();

  // --- ID-only external document: no name on load or body-only save --------
  const unnamedRow = await rowNamed("code-reviewer");
  checks.unnamedRecordRendersId = Boolean(unnamedRow);
  await openRowEditor("code-reviewer");
  checks.noNameSuggestionOnLoad = sheetName() === "" && sheetId() === "code-reviewer";
  setPrompt("#agent-prompt", "Global reviewer body edited");
  await clickSheet("Save");
  await waitToast("success", "body-only save answer");
  state = await fixtureState();
  const bodyUpdate = state.requests.update.at(-1) as Record<string, unknown>;
  notes.bodyUpdate = bodyUpdate;
  checks.bodyOnlySaveOmitsName =
    bodyUpdate?.targetId === "code-reviewer" &&
    bodyUpdate?.id === "code-reviewer" &&
    !hasKey(bodyUpdate, "name");
  checks.unnamedRecordStaysUnnamed = !hasKey(globalRecord(state, "code-reviewer") ?? {}, "name");
  await sheetClosed();

  // --- reversible identity edit keeps the file path and invents no name ----
  const originalPath = globalRecord(state, "code-reviewer")?.source?.path;
  await openRowEditor("code-reviewer");
  setInput("#agent-id", "renamed-reviewer");
  await clickSheet("Save");
  await waitToast("success", "rename save answer");
  state = await fixtureState();
  const renameUpdate = state.requests.update.at(-1) as Record<string, unknown>;
  notes.renameUpdate = renameUpdate;
  checks.renameTargetsOriginalId = renameUpdate?.targetId === "code-reviewer";
  checks.renameCarriesDesiredId = renameUpdate?.id === "renamed-reviewer";
  checks.renameOmitsName = !hasKey(renameUpdate, "name");
  checks.renameKeepsFilePath = globalRecord(state, "renamed-reviewer")?.source?.path === originalPath;
  await sheetClosed();

  await openRowEditor("renamed-reviewer");
  setInput("#agent-id", "code-reviewer");
  await clickSheet("Save");
  await waitToast("success", "reversible rename answer");
  state = await fixtureState();
  checks.reversibleIdEdit =
    Boolean(globalRecord(state, "code-reviewer")) && !globalRecord(state, "renamed-reviewer");
  await sheetClosed();

  // --- manual name writes and an explicit clear ----------------------------
  await openRowEditor("code-reviewer");
  setInput("#agent-name", "Code Reviewer");
  await clickSheet("Save");
  await waitToast("success", "manual name answer");
  state = await fixtureState();
  const nameUpdate = state.requests.update.at(-1) as Record<string, unknown>;
  checks.manualNameWritten = nameUpdate?.name === "Code Reviewer";
  checks.manualNameRecorded = globalRecord(state, "code-reviewer")?.name === "Code Reviewer";
  await sheetClosed();

  await openRowEditor("Code Reviewer");
  setInput("#agent-name", "");
  await clickSheet("Save");
  await waitToast("success", "clear name answer");
  state = await fixtureState();
  const clearUpdate = state.requests.update.at(-1) as Record<string, unknown>;
  checks.explicitClearSendsEmptyName = clearUpdate?.name === "";
  checks.explicitClearRemovesName = !hasKey(globalRecord(state, "code-reviewer") ?? {}, "name");
  await sheetClosed();

  // --- row menu reveal uses the shared reveal verb and explicit scope ------
  let menuItems = await openRowMenu("code-reviewer");
  notes.globalMenuLabels = menuLabels(menuItems);
  checks.globalMenuHasSharedLabels =
    menuLabels(menuItems).includes("Show in folder") &&
    menuLabels(menuItems).includes("Move to project…");
  await clickMenuItem("Show in folder");
  state = await fixtureState();
  const revealRequest = state.requests.reveal.at(-1) as Record<string, unknown>;
  checks.revealCarriedScope =
    revealRequest?.id === "code-reviewer" &&
    revealRequest?.scope === "global" &&
    revealRequest?.projectPath === null;

  // --- create: id -> name, name -> id, dirty lock, and manual clear ---------
  await click("New agent");
  await until(() => sheetOpen(), "suggestion sheet");
  setInput("#agent-id", "issue-triage");
  checks.idToNameSuggestion = sheetName() === "Issue Triage";
  setPrompt("#agent-prompt", "Triage body");
  await clickSheet("Save");
  await waitToast("success", "id-to-name create answer");
  state = await fixtureState();
  const firstCreate = state.requests.create.at(-1) as Record<string, unknown>;
  checks.explicitIdCreate = firstCreate?.id === "issue-triage";
  checks.suggestedNameNotPersisted = !hasKey(firstCreate, "name");
  await sheetClosed();

  await click("New agent");
  await until(() => sheetOpen(), "name-to-id sheet");
  setInput("#agent-name", "Release Notes");
  checks.nameToIdSuggestion = sheetId() === "release-notes";
  setPrompt("#agent-prompt", "Release body");
  await clickSheet("Save");
  await waitToast("success", "name-to-id create answer");
  state = await fixtureState();
  const secondCreate = state.requests.create.at(-1) as Record<string, unknown>;
  checks.nameToIdCreate = secondCreate?.id === "release-notes" && secondCreate?.name === "Release Notes";
  await sheetClosed();

  await click("New agent");
  await until(() => sheetOpen(), "dirty peer sheet");
  setInput("#agent-id", "manual-peer");
  setInput("#agent-name", "Custom Name");
  checks.manualNameLocksIdSuggestion = sheetId() === "manual-peer";
  setInput("#agent-name", "");
  setInput("#agent-id", "after-clear");
  checks.manualClearLocksSuggestion = sheetName() === "" && sheetId() === "after-clear";
  await clickSheet("Cancel");
  await sheetClosed();

  // --- duplicate ids: same scope inline, cross scope succeeds --------------
  await globalThis.fixtureSwitchProject(PROJECT_A);
  await until(() => row("Project reviewer") === null, "project B cleared");
  await click("New agent");
  await until(() => sheetOpen(), "duplicate sheet");
  await clickScopeSegment("Global");
  setInput("#agent-id", "planner");
  setPrompt("#agent-prompt", "Duplicate body");
  await clickSheet("Save");
  await until(() => document.querySelector("#agent-id-error"), "local duplicate error");
  checks.sameScopeDuplicateInline =
    sheetOpen() &&
    document.querySelector("#agent-id-error")?.textContent?.includes("already exists") ===
      true;
  state = await fixtureState();
  checks.sameScopeDuplicateNotSent = !state.requests.create.some(
    (request) => request.id === "planner",
  );
  setInput("#agent-id", "planner-alt");
  await clickSheet("Save");
  await waitToast("success", "duplicate retry answer");
  await sheetClosed();

  await applyTrap({ createDuplicateFor: "host-duplicate" });
  await click("New agent");
  await until(() => sheetOpen(), "host duplicate sheet");
  await clickScopeSegment("Global");
  setInput("#agent-id", "host-duplicate");
  setPrompt("#agent-prompt", "Host duplicate body");
  await clickSheet("Save");
  await until(() => document.querySelector("#agent-id-error"), "host duplicate error");
  checks.hostDuplicateInline =
    sheetOpen() &&
    document.querySelector("#agent-id-error")?.textContent?.includes("already exists") ===
      true;
  await applyTrap({ createDuplicateFor: null });
  setInput("#agent-id", "host-duplicate-fixed");
  await clickSheet("Save");
  await waitToast("success", "host duplicate retry answer");
  await sheetClosed();

  await globalThis.fixtureSwitchProject(PROJECT_B);
  await until(() => row("planner-alt"), "project B duplicate scope ready");
  await click("New agent");
  await until(() => sheetOpen(), "cross-scope sheet");
  setInput("#agent-id", "planner");
  setPrompt("#agent-prompt", "Project planner body");
  await clickSheet("Save");
  await waitToast("success", "cross-scope create answer");
  state = await fixtureState();
  const crossCreate = state.requests.create.at(-1) as Record<string, unknown>;
  checks.crossScopeCreateSucceeds =
    crossCreate?.id === "planner" &&
    crossCreate?.scope === "project" &&
    crossCreate?.projectPath === PROJECT_B;

  // --- project override provenance, toggle-back, and toggle rollback -------
  await globalThis.fixtureSwitchProject(PROJECT_A);
  const plannerRow = await rowNamed("Global planner");
  checks.projectOverrideDimsGlobalRow = plannerRow.classList.contains("is-off");
  // No restore button in the flattened list: toggling the global row back
  // to its global value clears only this project's override.
  const togglesBeforeToggleBack = (await fixtureState()).requests.setEnabled.length;
  const toggleBackSwitch = plannerRow.querySelector<HTMLButtonElement>('button[role="switch"]');
  if (!toggleBackSwitch) throw new Error("planner toggle missing");
  toggleBackSwitch.click();
  await untilAsync(
    () =>
      fixtureState().then(
        (value) => value.requests.setEnabled.length > togglesBeforeToggleBack,
      ),
    "toggle-back request",
  );
  state = await fixtureState();
  const toggleBackRequest = state.requests.setEnabled.at(-1) as Record<string, unknown>;
  checks.toggleBackSentGlobalWithProject =
    toggleBackRequest?.id === "planner" &&
    toggleBackRequest?.enabled === true &&
    toggleBackRequest?.level === "global" &&
    toggleBackRequest?.projectPath === PROJECT_A;
  checks.toggleBackClearedOnlyProjectOverride =
    !hasKey(state.overrides[PROJECT_A] ?? {}, "planner") &&
    globalRecord(state, "planner")?.enabled !== false &&
    !hasKey(state.overrides[PROJECT_B] ?? {}, "planner");
  await until(() => !row("Global planner")?.classList.contains("is-off"), "override toggled back");

  pickerOptions = await openPickerMenu();
  checks.pickerOfferedToggledBackAgent = pickerLabels(pickerOptions).includes("Global planner");
  await closeMenus();

  const toggle = (await rowNamed("Global planner")).querySelector<HTMLButtonElement>(
    'button[role="switch"]',
  );
  if (!toggle) throw new Error("planner toggle missing");
  toggle.click();
  await untilAsync(() => fixtureState().then((value) => value.requests.setEnabled.length > 0), "toggle request");
  state = await fixtureState();
  const enabledRequest = state.requests.setEnabled.at(-1) as Record<string, unknown>;
  checks.toggleSentProjectOverride =
    enabledRequest?.id === "planner" &&
    enabledRequest?.enabled === false &&
    enabledRequest?.level === "global" &&
    enabledRequest?.projectPath === PROJECT_A;
  await until(() => row("Global planner")?.classList.contains("is-off"), "planner disabled row");
  checks.disabledRowStillInSettings = Boolean(row("Global planner"));
  checks.savedSelectionNotRewritten =
    useAppStore.getState().settings?.defaultAgentId === "planner" &&
    useAppStore.getState().projectMeta[PROJECT_A]?.primaryAgentId === undefined;
  const chip = document.querySelector<HTMLButtonElement>(
    '.composer-agent button[aria-label^="Select agent:"]',
  );
  checks.disabledChipKeepsSavedLabel = chip?.getAttribute("aria-label")?.includes("Global planner") === true;
  pickerOptions = await openPickerMenu();
  checks.disabledAgentUnavailableInPicker =
    !pickerLabels(pickerOptions).includes("Global planner") &&
    !pickerLabels(pickerOptions).includes("Disabled agent");
  await closeMenus();

  await globalThis.fixtureSwitchProject(PROJECT_B);
  await until(() => row("code-reviewer"), "rollback row ready");
  await applyTrap({ setEnabledFailsFor: "code-reviewer" });
  const rollbackToggle = (await rowNamed("code-reviewer")).querySelector<HTMLButtonElement>(
    'button[role="switch"]',
  );
  if (!rollbackToggle) throw new Error("code-reviewer toggle missing");
  rollbackToggle.click();
  await untilAsync(() => fixtureState().then((value) => value.requests.setEnabled.length > 1), "failed toggle request");
  await waitToast("error", "failed toggle answer");
  checks.failedToggleRollsBack = Boolean(
    await until(() => {
      const target = row("code-reviewer");
      return target && !target.classList.contains("is-off") ? target : null;
    }, "failed toggle rollback"),
  );
  state = await fixtureState();
  checks.rollbackRequestAddressedGlobalRow = (() => {
    const request = state.requests.setEnabled.at(-1) as Record<string, unknown>;
    return (
      request?.id === "code-reviewer" &&
      request?.enabled === false &&
      request?.level === "global" &&
      request?.projectPath === PROJECT_B
    );
  })();
  await applyTrap({ setEnabledFailsFor: null });

  // --- project row labels and one real global -> project move --------------
  menuItems = await openRowMenu("Release Notes");
  checks.projectMenuHasMoveToGlobal = menuLabels(menuItems).includes("Move to Global");
  await closeMenus();

  await globalThis.fixtureSwitchProject(PROJECT_A);
  await until(() => row("Global planner"), "move source ready");
  menuItems = await openRowMenu("Global planner");
  notes.moveSourceMenuLabels = menuLabels(menuItems);
  checks.globalMenuOffersMoveToProject = menuLabels(menuItems).includes("Move to project…");
  await clickMenuItem("Move to project…");
  await until(
    () => document.querySelector(".agent-capability-move-picker"),
    "move destination chooser",
  );
  await chooseMoveDestination("project-a");
  await click("Move");
  await untilAsync(() => fixtureState().then((value) => value.requests.transfer.length > 0), "transfer request");
  state = await fixtureState();
  const transferRequest = state.requests.transfer.at(-1) as Record<string, unknown>;
  notes.transferRequest = transferRequest;
  checks.transferPayload =
    JSON.stringify(transferRequest) ===
    JSON.stringify({
      id: "planner",
      from: { level: "global" },
      to: { level: "project", projectPath: PROJECT_A },
    });
  checks.transferMovedRecord = Boolean(projectRecord(state, PROJECT_A, "planner")) && !globalRecord(state, "planner");

  // --- Skills settings: flattened list, field model, menus, save/reveal/scope -
  await skillRowNamed("Review Checklist");
  await skillRowNamed("Disabled Skill");
  checks.skillDisabledRowVisibleDimmed =
    skillRow("Disabled Skill")?.classList.contains("is-off") === true;

  let skillMenu = await openSkillRowMenu("Review Checklist");
  notes.skillGlobalMenuLabels = menuLabels(skillMenu);
  checks.skillGlobalMenuSharedLabels =
    menuLabels(skillMenu).includes("Show in folder") &&
    menuLabels(skillMenu).includes("Move to project…") &&
    menuLabels(skillMenu).includes("Delete");
  await clickMenuItem("Show in folder");
  state = await fixtureState();
  let skillReveal = state.skillRequests.reveal.at(-1) as Record<string, unknown>;
  checks.skillMenuRevealPayload =
    skillReveal?.id === "review-checklist" && skillReveal?.level === "global";

  skillMenu = await openSkillRowMenu("Review Checklist");
  checks.skillUnarmedDeleteLabel = menuLabels(skillMenu).includes("Delete");
  await clickMenuItem("Delete");
  skillMenu = [
    ...document.querySelectorAll<HTMLButtonElement>(".agent-capability-menu [role='menuitem']"),
  ];
  checks.skillArmedDeleteLabel = menuLabels(skillMenu).includes("Click again to delete");
  await closeMenus();

  await openSkillRowEditor("Review Checklist");
  const skillFields = skillFieldOrder();
  notes.skillFields = skillFields;
  checks.skillFieldOrder =
    JSON.stringify(skillFields.map((field) => field.text)) ===
      JSON.stringify(["Name", "Description", "Body"]) &&
    skillFields.map((field) => field.for).join(",") ===
      "skill-name,skill-description,skill-body";
  checks.skillHasNoIdField =
    document.querySelector("#skill-id") === null &&
    !skillFields.some((field) => field.text === "ID");
  checks.skillEditHasNoScopeSelector =
    document.querySelector(".ext-sheet-body .settings-segment") === null;
  const skillDescription = descriptionMetrics("#skill-description");
  notes.skillDescription = skillDescription;
  checks.skillDescriptionMatchesAgent =
    skillDescription.tag === "TEXTAREA" &&
    skillDescription.rows === 2 &&
    skillDescription.hasSharedClass &&
    skillDescription.minHeight === agentDescription.minHeight &&
    skillDescription.minHeight === "68px" &&
    Math.abs(skillDescription.height - agentDescription.height) <= 1 &&
    skillDescription.height >= 66 &&
    skillDescription.height <= 70;

  checks.skillUsesSharedFieldShell =
    document.querySelectorAll(".ext-sheet-body > div[class*='space-y-1']").length >= 3 &&
    Boolean(document.querySelector(".ext-sheet-body > div[class*='space-y-1'] .ui-help-icon")) &&
    (document.querySelector(".ext-byte-count")?.textContent?.trim() ?? "").includes("128 KB");

  const updatesBeforeInvalidSave = (await fixtureState()).skillRequests.update.length;
  setInput("#skill-name", "");
  await clickSheet("Save");
  await until(() => document.querySelector("#skill-name-error"), "skill name error");
  checks.skillInvalidSaveStaysOpen =
    skillSheetOpen() &&
    document.querySelector("#skill-name-error")?.getAttribute("role") === "alert" &&
    document.querySelector("#skill-name")?.getAttribute("aria-invalid") === "true" &&
    document.querySelector("#skill-name")?.getAttribute("aria-describedby") ===
      "skill-name-error";
  state = await fixtureState();
  checks.skillInvalidSaveNotSent = state.skillRequests.update.length === updatesBeforeInvalidSave;
  setInput("#skill-name", "Review Checklist");
  setPrompt("#skill-description", "Updated global skill");
  setPrompt("#skill-body", "Updated body");
  await clickSheet("Save");
  await waitToast("success", "skill save answer");
  await skillSheetClosed();
  state = await fixtureState();
  const skillUpdate = state.skillRequests.update.at(-1) as Record<string, unknown>;
  notes.skillUpdate = skillUpdate;
  checks.skillSavePayload =
    skillUpdate?.id === "review-checklist" &&
    skillUpdate?.name === "Review Checklist" &&
    skillUpdate?.description === "Updated global skill" &&
    skillUpdate?.body === "Updated body" &&
    skillUpdate?.enabled === true &&
    skillUpdate?.level === "global" &&
    !hasKey(skillUpdate, "projectPath");

  await openSkillRowEditor("Review Checklist");
  await clickSheet("Show in folder");
  state = await fixtureState();
  skillReveal = state.skillRequests.reveal.at(-1) as Record<string, unknown>;
  checks.skillSheetRevealPayload =
    skillReveal?.id === "review-checklist" && skillReveal?.level === "global";
  await clickSheet("Cancel");
  await skillSheetClosed();

  // Flattened list: no management mode. Project A comes from the
  // always-shown project picker; its rows sit beside the global rows.
  await selectSkillsProject("project-a");
  await skillRowNamed("Project Note");
  await skillRowNamed("Review Checklist");
  checks.skillFlattenedListShowsGlobalAndProject = Boolean(
    skillRow("Review Checklist") && skillRow("Project Note"),
  );
  const skillProjectMenu = await openSkillRowMenu("Project Note");
  notes.skillProjectMenuLabels = menuLabels(skillProjectMenu);
  checks.skillProjectMenuSharedLabels =
    menuLabels(skillProjectMenu).includes("Show in folder") &&
    menuLabels(skillProjectMenu).includes("Move to Global") &&
    menuLabels(skillProjectMenu).includes("Delete");
  await clickMenuItem("Show in folder");
  state = await fixtureState();
  skillReveal = state.skillRequests.reveal.at(-1) as Record<string, unknown>;
  checks.skillProjectRevealPayload =
    skillReveal?.id === "project-note" &&
    skillReveal?.level === "project" &&
    skillReveal?.projectPath === PROJECT_A;

  const skillToggle = skillRow("Review Checklist")?.querySelector<HTMLButtonElement>(
    'button[role="switch"]',
  );
  if (!skillToggle) throw new Error("skill override toggle missing");
  skillToggle.click();
  await untilAsync(
    () => fixtureState().then((value) => value.skillRequests.setEnabled.length > 0),
    "skill override request",
  );
  state = await fixtureState();
  const skillToggleRequest = state.skillRequests.setEnabled.at(-1) as Record<string, unknown>;
  checks.skillProjectOverridePayload =
    skillToggleRequest?.id === "review-checklist" &&
    skillToggleRequest?.enabled === false &&
    skillToggleRequest?.level === "global" &&
    skillToggleRequest?.projectPath === PROJECT_A;

  const skillScopeSegment = (label: string) =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        ".ext-sheet-body .settings-segment button",
      ),
    ].find((node) => node.textContent?.trim() === label) ?? null;
  const skillNew = await until(
    () =>
      document.querySelector<HTMLButtonElement>(
        "#skills button[aria-label='Create in global']",
      ),
    "create skill",
  );
  skillNew.click();
  await until(() => skillSheetOpen(), "new skill sheet");
  // The create sheet opens at Global; its selector names the destination.
  checks.skillCreateOpensAtGlobal =
    skillScopeSegment("Global")?.getAttribute("aria-checked") === "true";
  await clickScopeSegment("Project");
  checks.skillCreateProjectSegmentSelected =
    skillScopeSegment("Project")?.getAttribute("aria-checked") === "true";
  const createsBeforeCap = (await fixtureState()).skillRequests.create.length;
  setInput("#skill-name", "Fixture Skill");
  setPrompt("#skill-description", "When to use the fixture skill");
  setPrompt("#skill-body", "x".repeat(128 * 1024 + 1));
  await clickSheet("Save");
  await until(() => document.querySelector("#skill-body-error"), "oversize skill body error");
  checks.skillSizeCapEnforced =
    skillSheetOpen() &&
    document.querySelector("#skill-body")?.getAttribute("aria-invalid") === "true" &&
    document.querySelector("#skill-body-error")?.getAttribute("role") === "alert" &&
    (await fixtureState()).skillRequests.create.length === createsBeforeCap;
  setPrompt("#skill-body", "Fixture body");
  await clickSheet("Save");
  await waitToast("success", "project skill create answer");
  await skillSheetClosed();
  state = await fixtureState();
  const skillCreate = state.skillRequests.create.at(-1) as Record<string, unknown>;
  notes.skillCreate = skillCreate;
  checks.skillProjectCreatePayload =
    skillCreate?.name === "Fixture Skill" &&
    skillCreate?.description === "When to use the fixture skill" &&
    skillCreate?.body === "Fixture body" &&
    skillCreate?.enabled === true &&
    skillCreate?.level === "project" &&
    skillCreate?.projectPath === PROJECT_A &&
    (skillCreate?.scope as { mode?: string } | undefined)?.mode === "projects" &&
    Boolean(skillProjectRecord(state, PROJECT_A, "fixture-skill"));

  const failed = Object.entries(checks).filter(([, value]) => !value).map(([key]) => key);
  return { ok: failed.length === 0, checks, notes, failed };
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return {
      ok: false,
      checks: {},
      notes: { probeError: detail, stack: error instanceof Error ? error.stack : undefined },
      failed: [detail],
    };
  }
};
