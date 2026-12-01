/**
 * Real Primary-agent settings UI, with only the host IPC boundary as a
 * fixture. Covers the defects the audit found:
 *
 * - F4: the global default row lists builtin + global definitions while a
 *   project is open, and asks the catalog for them explicitly.
 * - F2/F15: editing a project definition sends its stored scope and the
 *   project captured when the sheet opened, so a project switch mid-edit can
 *   never retarget the write, and the same-id global definition survives.
 * - F3: a host `{agent: null}` / `{ok: false}` answer is an error toast, never
 *   a success toast.
 * - F15: a stale read whose editing context changed cannot populate the sheet.
 * - F18: name/prompt labels, aria-invalid + aria-describedby errors outside
 *   the label, and the scope group's accessible name.
 */
import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { AgentPrimaryAgentsPage } from "../../apps/desktop/src/components/settings/AgentPrimaryAgentsPage";
import { DefaultAgentRow } from "../../apps/desktop/src/components/settings/DefaultAgentRow";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

declare global {
  var primaryAgentSettingsProbe: () => Promise<unknown>;
  var fixtureSwitchProject: (path: string) => void;
}

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: en } }, initImmediate: false });
useAppStore.setState({
  sessions: [],
  toasts: [],
  openProjectPaths: ["/fixture/project-a"],
  projectMeta: {},
  runningSessions: { background: false },
} as never);
useAppStore.setState({ workspace: { path: "/fixture/project-a" } } as never);

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <aside className="fixture-controls">
      <strong>Primary-agent settings regression</strong>
      <small>Real Agent settings UI · mocked host IPC boundary</small>
    </aside>
    <main className="fixture-page">
      <section id="primary-agents">
        <AgentPrimaryAgentsPage />
      </section>
      <section id="default-agent">
        <DefaultAgentRow
          settings={{ defaultAgentId: "agent" } as never}
          saveSettings={async () => undefined}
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

const tick = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

function button(label: string) {
  return (
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) =>
        node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
    ) ?? null
  );
}

async function click(label: string) {
  (await until(() => button(label), label)).click();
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
  return until(() => row(name), `row ${name}`);
}

async function openRowEditor(name: string) {
  const target = await rowNamed(name);
  const edit = target.querySelector<HTMLButtonElement>(
    "button[aria-label^='Edit ']",
  );
  if (!edit) throw new Error(`no edit button on ${name}`);
  edit.click();
  await tick();
}

function setValue(
  selector: string,
  value: string,
  prototype: typeof HTMLInputElement.prototype | typeof HTMLTextAreaElement.prototype,
) {
  const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!element) throw new Error(`missing control ${selector}`);
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  return element;
}

const setInput = (selector: string, value: string) =>
  setValue(selector, value, HTMLInputElement.prototype);
const setPrompt = (selector: string, value: string) =>
  setValue(selector, value, HTMLTextAreaElement.prototype);

const sheetOpen = () => Boolean(document.querySelector("#primary-agent-sheet-title"));

async function sheetClosed() {
  await until(() => !sheetOpen(), "sheet closed");
}

function sheetName() {
  return document.querySelector<HTMLInputElement>("#primary-agent-name")?.value ?? null;
}

async function openDefaultAgentMenu() {
  await click("Default agent");
  return until(
    () => {
      const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      return options.length > 0 ? options : null;
    },
    "default agent options",
  );
}

async function closeMenus() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
}

function optionLabels(options: readonly HTMLButtonElement[]) {
  return options.map(
    (option) => option.querySelector(".settings-menu-select-option-label")?.textContent?.trim() ?? "",
  );
}

/**
 * The bridge only carries `invoke` in this fixture (no `on`), so the probe's
 * own fixture channels bypass `api` and unwrap the `{ ok, data }` envelope.
 */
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

async function fixtureState() {
  return fixtureInvoke<{
    requests: { catalog: unknown[]; update: unknown[]; remove: unknown[] };
    records: Record<string, unknown>;
  }>("fixture/state");
}

async function applyTrap(patch: Record<string, unknown>) {
  await fixtureInvoke("fixture/trap", patch);
}

globalThis.fixtureSwitchProject = (path: string) => {
  useAppStore.setState({ workspace: { path } } as never);
};

globalThis.primaryAgentSettingsProbe = async () => {
  const checks: Record<string, boolean> = {};
  const notes: Record<string, unknown> = {};
  const toasts = () => useAppStore.getState().toasts.map((toast) => ({ ...toast }));
  const clearToasts = () => useAppStore.setState({ toasts: [] });

  // --- F4: global default options, explicit global catalog request ----------
  await rowNamed("Global planner");
  await rowNamed("Project reviewer");
  let options = await openDefaultAgentMenu();
  const defaultLabels = optionLabels(options);
  notes.defaultLabels = defaultLabels;
  checks.defaultRowBuiltinAndGlobalOnly =
    defaultLabels.includes("Agent") && defaultLabels.includes("Global planner") &&
    !defaultLabels.includes("Project reviewer");
  await closeMenus();
  let state = await fixtureState();
  notes.catalogRequests = state.requests.catalog;
  // The renderer→main payload for the default row is exactly
  // `{ projectPath: null }`: an omitted key would resolve against the active
  // project on the host, which is the defect this stage exists for.
  checks.defaultRowAskedForGlobalExplicitly = state.requests.catalog.some(
    (request) => JSON.stringify(request) === JSON.stringify({ projectPath: null }),
  );

  // --- F15: a stale read cannot populate a newer editing context ------------
  await applyTrap({ readDelay: { "global:planner": 140 } });
  await openRowEditor("Global planner");
  await openRowEditor("Project reviewer");
  await until(() => sheetName() === "Project reviewer", "newer sheet wins");
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 200));
  checks.staleReadDiscarded = sheetName() === "Project reviewer";
  notes.sheetAfterStaleRead = sheetName();
  // The sheet shows the project definition, and the project picker is frozen
  // for as long as the sheet is open.
  checks.projectPickerDisabledWhileEditing = Boolean(
    document.querySelector<HTMLButtonElement>('button[aria-label="Project"]')?.disabled,
  );

  // --- F18 (editing): explicit labels and a static scope --------------------
  checks.editingNameLabel = Boolean(
    document.querySelector('label[for="primary-agent-name"]'),
  );
  checks.editingPromptLabel = Boolean(
    document.querySelector('label[for="primary-agent-prompt"]'),
  );
  const staticScope = document.querySelector<HTMLElement>(".ext-sheet-static");
  const scopeLabel = document.querySelector("#primary-agent-scope-label");
  checks.editingScopeNamed = Boolean(
    staticScope && scopeLabel && document.getElementById(staticScope.getAttribute("aria-labelledby") ?? "") === scopeLabel,
  );

  // --- F2/F15: a project switch mid-edit cannot retarget the save -----------
  clearToasts();
  setPrompt("#primary-agent-prompt", "Edited project prompt");
  globalThis.fixtureSwitchProject("/fixture/project-b");
  await tick();
  await click("Save");
  // Either answer is observed here so a wrong destination still reports its
  // checks instead of timing out on the sheet staying open.
  await until(
    () => toasts().some((toast) => toast.variant === "success" || toast.variant === "error"),
    "project save answer",
  );
  await tick();
  checks.projectSaveToastedSuccess = toasts().some(
    (toast) => toast.variant === "success" && toast.message === "Saved Project reviewer",
  );
  checks.projectSaveHadNoError = !toasts().some((toast) => toast.variant === "error");
  if (sheetOpen()) {
    await click("Cancel");
  }
  await sheetClosed();
  state = await fixtureState();
  notes.lastUpdate = state.requests.update.at(-1);
  // The update payload is flat: `{ id, scope, projectPath, ...fields }`.
  const update = state.requests.update.at(-1) as {
    id: string;
    scope?: string;
    projectPath?: string | null;
    prompt?: string;
  };
  checks.saveCarriedStoredScope = update?.scope === "project";
  checks.saveKeptCapturedProject = update?.projectPath === "/fixture/project-a";
  checks.saveKeptPrompt = update?.prompt === "Edited project prompt";
  const records = state.records as {
    global: { id: string; prompt: string }[];
    projects: Record<string, { id: string; prompt: string }[]>;
  };
  checks.globalRecordPreserved =
    records.global.find((agent) => agent.id === "reviewer")?.prompt === "Global prompt";
  checks.projectRecordUpdated =
    records.projects["/fixture/project-a"]?.find((agent) => agent.id === "reviewer")
      ?.prompt === "Edited project prompt";
  checks.otherProjectUntouched =
    (records.projects["/fixture/project-b"] ?? []).every(
      (agent) => agent.id !== "reviewer",
    );
  globalThis.fixtureSwitchProject("/fixture/project-a");
  await tick();

  // --- F3: a null update answer is a failure, not a save --------------------
  await rowNamed("Project reviewer");
  clearToasts();
  await applyTrap({ updateNullFor: "reviewer" });
  await openRowEditor("Project reviewer");
  setPrompt("#primary-agent-prompt", "Should not persist");
  await click("Save");
  // Observe either answer: a mutant that announces the null record as a save
  // must report a check failure, not hang waiting for an error toast.
  await until(
    () => toasts().some((toast) => toast.variant === "error" || toast.variant === "success"),
    "null-update answer",
  );
  checks.nullUpdateIsError = toasts().some((toast) => toast.variant === "error");
  checks.nullUpdateHasNoSuccess = !toasts().some((toast) => toast.variant === "success");
  checks.nullUpdateToastLocalized = toasts().some(
    (toast) => toast.variant === "error" && toast.message === "This agent no longer exists.",
  );
  notes.nullUpdateToasts = toasts();
  if (sheetOpen()) {
    await click("Cancel");
  }
  await sheetClosed();
  await applyTrap({ updateNullFor: null });

  // --- F3: remove must not report success when the host says ok:false ------
  await rowNamed("Project reviewer");
  clearToasts();
  await applyTrap({ removeOk: false });
  await click("Agent actions for Project reviewer");
  await click("Delete");
  await click("Click again to delete");
  await until(() => toasts().length > 0, "remove failure toast");
  checks.removeFailureIsError = toasts().some((toast) => toast.variant === "error");
  checks.removeFailureHasNoSuccess = !toasts().some((toast) => toast.variant === "success");
  checks.removeFailureKeepsRow = Boolean(await rowNamed("Project reviewer"));
  notes.removeToasts = toasts();
  await applyTrap({ removeOk: true });

  // --- A real delete still reports success --------------------------------
  clearToasts();
  await click("Agent actions for Project reviewer");
  await click("Delete");
  await click("Click again to delete");
  await until(
    () => toasts().some((toast) => toast.variant === "success"),
    "remove success toast",
  );
  checks.removeSuccessToasted = toasts().some(
    (toast) => toast.variant === "success" && toast.message === "Deleted Project reviewer",
  );
  await tick();
  state = await fixtureState();
  notes.lastRemove = state.requests.remove.at(-1);
  const removeRequest = state.requests.remove.at(-1) as {
    id: string;
    scope?: string;
    projectPath?: string | null;
  };
  checks.removeCarriedScope =
    removeRequest?.scope === "project" && removeRequest?.projectPath === "/fixture/project-a";
  const afterRemove = state.records as {
    global: { id: string }[];
    projects: Record<string, { id: string }[]>;
  };
  checks.globalRecordSurvivedRemove = afterRemove.global.some(
    (agent) => agent.id === "reviewer",
  );
  checks.projectRecordRemoved =
    (afterRemove.projects["/fixture/project-a"] ?? []).every(
      (agent) => agent.id !== "reviewer",
    ) && Boolean(document.querySelector(".agent-capability-row"));

  // --- F18 (create): empty submit marks the controls, scope group named ----
  await click("New agent");
  await until(() => sheetOpen(), "create sheet");
  const scopeGroup = document.querySelector<HTMLElement>(
    '[role="group"][aria-label="Scope"]',
  );
  checks.scopeGroupNamed = Boolean(scopeGroup);
  await click("Save");
  const nameInput = document.querySelector<HTMLInputElement>("#primary-agent-name");
  const promptInput = document.querySelector<HTMLTextAreaElement>("#primary-agent-prompt");
  const nameError = document.querySelector("#primary-agent-name-error");
  const promptError = document.querySelector("#primary-agent-prompt-error");
  checks.nameAriaInvalid = nameInput?.getAttribute("aria-invalid") === "true";
  checks.promptAriaInvalid = promptInput?.getAttribute("aria-invalid") === "true";
  checks.nameDescribedBy =
    nameInput?.getAttribute("aria-describedby") === "primary-agent-name-error" &&
    Boolean(nameError);
  checks.promptDescribedBy =
    promptInput?.getAttribute("aria-describedby") === "primary-agent-prompt-error" &&
    Boolean(promptError);
  checks.errorsOutsideLabels = [nameError, promptError].every(
    (error) => Boolean(error) && !error!.closest("label"),
  );
  checks.createLabels = Boolean(
    document.querySelector('label[for="primary-agent-name"]') &&
      document.querySelector('label[for="primary-agent-prompt"]'),
  );
  await click("Cancel");
  await sheetClosed();

  const failed = Object.entries(checks).filter(([, value]) => !value).map(([key]) => key);
  return { ok: failed.length === 0, checks, notes, failed };
};
