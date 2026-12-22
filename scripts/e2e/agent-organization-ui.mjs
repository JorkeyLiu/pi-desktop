// Real-UI driver helpers for scripts/e2e-agent-organization-product.mjs.
//
// Every interaction goes through the DOM the user sees: elements are resolved
// from the contract candidates (agent-organization-contract.mjs), scrolled into
// view, and activated with real CDP mouse input (driver.realClick). Form fields
// are filled with the native value setter + input/change events React observes.
// Synchronization is condition-based via waitFor — never an arbitrary sleep.
// A surface that never appears raises ContractGap with a DOM diagnostic.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { AGENTS, ContractGap, UI } from "./agent-organization-contract.mjs";
import { waitFor } from "./wait.mjs";

const UI_TIMEOUT = 30_000;

// ---------------------------------------------------------------------------
// Browser-side resolver. Serialized into evaluate() so resolution and the
// measurement happen against the live DOM in one turn.
// ---------------------------------------------------------------------------
const RESOLVER = /* js */ `
function __orgVisible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
}
function __orgText(el) { return (el?.textContent ?? "").trim().replace(/\\s+/g, " "); }
function __orgMatches(el, c) {
  if (c.testid) return el.getAttribute("data-testid") === c.testid;
  if (c.css) { try { return el.matches(c.css); } catch { return false; } }
  const aria = el.getAttribute("aria-label") ?? "";
  if (c.aria) return aria === c.aria;
  if (c.ariaPrefix) return aria.startsWith(c.ariaPrefix);
  if (c.ariaContains) return aria.includes(c.ariaContains);
  if (c.text) {
    const interactive = el.closest("button, a, [role='menuitem'], [role='menuitemradio'], [role='option'], [role='radio'], [role='switch'], input, textarea, select, summary, [tabindex]");
    return Boolean(interactive) && __orgText(el) === c.text;
  }
  if (c.label) {
    // Associated <label>, or a field container whose first label-ish text matches.
    const id = el.getAttribute("id");
    if (id && document.querySelector("label[for='" + CSS.escape(id) + "']")?.textContent?.trim() === c.label) return true;
    if (el.closest("label")?.textContent?.trim().startsWith(c.label)) return true;
    const host = el.closest("[data-testid], .field, .form-field, .settings-field, div");
    return Boolean(host && host.querySelector("label, .field-label")?.textContent?.trim() === c.label &&
      (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.getAttribute("contenteditable") === "true"));
  }
  return false;
}
function __orgResolve(candidates, scopeCss) {
  const scope = scopeCss ? document.querySelector(scopeCss) : document;
  if (!scope) return null;
  const all = Array.from(scope.querySelectorAll("*"));
  for (const c of candidates) {
    const hit = all.find((el) => __orgMatches(el, c) && __orgVisible(el));
    if (hit) return hit;
  }
  return null;
}
function __orgClickable(el) {
  const btn = el.closest("button");
  if (btn && __orgVisible(btn)) return btn;
  return el;
}
function __orgInfo(el) {
  if (!el) return null;
  el.scrollIntoView({ block: "center" });
  const target = __orgClickable(el);
  const r = target.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  // A portaled menu sits at the viewport origin until its anchor pass gives
  // it a position: its rect is real but invisible, and hit testing at its
  // center lands on whatever is underneath. Only a center point that
  // actually hits the target (or a descendant / its button) may be clicked.
  const at = document.elementFromPoint(cx, cy);
  const hitOk = Boolean(at && (at === target || target.contains(at) || at.closest?.("button") === target));
  return {
    found: true,
    tag: target.tagName,
    text: __orgText(target).slice(0, 120),
    ariaLabel: target.getAttribute("aria-label"),
    ariaPressed: target.getAttribute("aria-pressed"),
    ariaChecked: target.getAttribute("aria-checked"),
    ariaExpanded: target.getAttribute("aria-expanded"),
    w: r.width,
    h: r.height,
    disabled: target.disabled === true,
    value: "value" in target ? String(target.value).slice(0, 200) : undefined,
    x: cx,
    y: cy,
    hitOk,
    inViewport: r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
  };
}
`;

async function resolveInfo(driver, candidates, scopeCss = null) {
  return driver.evaluate(`(() => { ${RESOLVER}
    const el = __orgResolve(${JSON.stringify(candidates)}, ${JSON.stringify(scopeCss)});
    return __orgInfo(el);
  })()`);
}

export async function domDiagnostic(driver) {
  try {
    return await driver.evaluate(`(() => {
      const pick = (sel, attr, n) => Array.from(document.querySelectorAll(sel)).slice(0, n).map((el) =>
        attr ? (el.getAttribute(attr) ?? "") : (el.textContent ?? "").trim().slice(0, 80)).filter(Boolean);
      return {
        headings: pick("h1, h2, h3", null, 12),
        testids: pick("[data-testid]", "data-testid", 80),
        buttons: pick("button", "aria-label", 30),
        bodyStart: (document.body?.innerText ?? "").trim().slice(0, 600),
      };
    })()`);
  } catch (error) {
    return { diagnosticError: String(error) };
  }
}

async function gap(driver, surface, detail) {
  const diag = await domDiagnostic(driver).catch(() => null);
  return new ContractGap(surface, `${detail} :: ${JSON.stringify(diag)?.slice(0, 1200) ?? ""}`);
}

/** Resolve a candidate list (optionally scoped by CSS) by condition-waiting. */
export async function waitResolved(driver, candidates, surface, { scopeCss = null, timeoutMs = UI_TIMEOUT } = {}) {
  let info = null;
  try {
    await waitFor(async () => {
      info = await resolveInfo(driver, candidates, scopeCss).catch(() => null);
      return Boolean(info?.found && info.inViewport !== false);
    }, timeoutMs, `UI surface "${surface}"`);
  } catch {
    throw await gap(driver, surface, `no candidate resolved within ${timeoutMs}ms`);
  }
  return info;
}

/** Real click (CDP mouse) on the first resolved candidate. */
export async function clickCandidate(driver, candidates, surface, opts = {}) {
  await waitResolved(driver, candidates, surface, opts);
  let info = null;
  let prevSig = null;
  try {
    await waitFor(async () => {
      info = await resolveInfo(driver, candidates, opts.scopeCss ?? null).catch(() => null);
      if (!info?.found || !info.hitOk) { prevSig = null; return false; }
      // Entrance animations and anchor repositioning move the rect between
      // polls; only a rect seen unchanged twice is safe to click.
      const sig = `${Math.round(info.x)},${Math.round(info.y)},${Math.round(info.w ?? 0)},${Math.round(info.h ?? 0)}`;
      if (sig === prevSig) return true;
      prevSig = sig;
      return false;
    }, opts.timeoutMs ?? UI_TIMEOUT, `clickable "${surface}"`);
  } catch {
    throw await gap(driver, surface, "target center never became the hit-tested element at a stable rect");
  }
  await driver.realClick(info.x, info.y);
  return info;
}

/** Fill an input/textarea via the native setter React controlled inputs observe. */
export async function fillCandidate(driver, candidates, value, surface, opts = {}) {
  await waitResolved(driver, candidates, surface, opts);
  const scopeJson = JSON.stringify(opts.scopeCss ?? null);
  const filled = await driver.evaluate(`(() => { ${RESOLVER}
    const el = __orgResolve(${JSON.stringify(candidates)}, ${scopeJson});
    if (!el) return false;
    el.scrollIntoView({ block: "center" });
    el.focus();
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, ${JSON.stringify(value)});
    else el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value === ${JSON.stringify(value)};
  })()`).catch(() => false);
  if (!filled) throw await gap(driver, surface, "native value setter did not stick");
  try {
    await waitFor(async () => {
      const info = await resolveInfo(driver, candidates, opts.scopeCss ?? null).catch(() => null);
      return info?.value === value;
    }, 10_000, `field "${surface}" kept value`);
  } catch {
    throw await gap(driver, surface, "field value did not survive re-render");
  }
}

const SHEET_CSS = '[data-testid="agent-editor-sheet"]';
const ROW_CSS = (id) => `[data-testid="agent-row-${id}"]`;

async function realClickIn(driver, expression, surface, timeoutMs = UI_TIMEOUT) {
  let info = null;
  let prevSig = null;
  try {
    await waitFor(async () => {
      info = await driver.evaluate(`(() => { ${RESOLVER} return (() => { ${expression} })(); })()`).catch(() => null);
      if (!info?.found || info.inViewport === false || !info.hitOk) { prevSig = null; return false; }
      const sig = `${Math.round(info.x)},${Math.round(info.y)},${Math.round(info.w ?? 0)},${Math.round(info.h ?? 0)}`;
      if (sig === prevSig) return true;
      prevSig = sig;
      return false;
    }, timeoutMs, surface);
  } catch {
    throw await gap(driver, surface, "target never became clickable");
  }
  await driver.realClick(info.x, info.y);
  return info;
}

// ---------------------------------------------------------------------------
// Settings navigation
// ---------------------------------------------------------------------------
export async function openSettingsAgents(driver) {
  const already = await resolveInfo(driver, UI.organizationSection).catch(() => null);
  if (!already?.found) {
    await clickCandidate(driver, UI.navSettings, "settings-nav");
    await waitResolved(driver, UI.settingsShell, "settings-shell");
    const nav = await resolveInfo(driver, UI.navAgents).catch(() => null);
    if (nav?.found) {
      await clickCandidate(driver, UI.navAgents, "settings-agents-nav");
    } else {
      // Last-resort router call, only when the nav control itself is absent.
      await driver.evaluate(`window.__PI_DESKTOP__?.setSettingsTab?.("agents")`);
    }
  }
  await waitResolved(driver, UI.organizationSection, "agent-organization-section");
}

export async function closeSettings(driver) {
  const shell = await resolveInfo(driver, UI.settingsShell).catch(() => null);
  if (!shell?.found) return;
  await clickCandidate(driver, UI.navBackToApp, "back-to-app");
  await waitFor(async () => {
    const info = await resolveInfo(driver, UI.composer).catch(() => null);
    return Boolean(info?.found);
  }, UI_TIMEOUT, "composer after closing settings");
}

// ---------------------------------------------------------------------------
// Agent editor
// ---------------------------------------------------------------------------
async function setToolsViaUi(driver, desiredTools) {
  const modeLabel = desiredTools.length === 0 ? "No tools" : "Specific tools";
  await realClickIn(driver, `
    const el = __orgResolve([{text: ${JSON.stringify(modeLabel)}}], ${JSON.stringify(SHEET_CSS)});
    return __orgInfo(el);`, `tools-mode:${modeLabel}`);
  // Wait until the radio reports the selected mode (aria-checked or pressed).
  await waitFor(async () => {
    const state = await driver.evaluate(`(() => { ${RESOLVER}
      const el = __orgResolve([{text: ${JSON.stringify(modeLabel)}}], ${JSON.stringify(SHEET_CSS)});
      return el ? (el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed")) : null;
    })()`).catch(() => null);
    return state === "true";
  }, 10_000, `tools mode "${modeLabel}" selected`);

  if (desiredTools.length === 0) return;
  const ordinary = ["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"];
  for (const tool of ordinary) {
    const want = desiredTools.includes(tool);
    const info = await waitResolved(driver, [{ text: tool }], `tool:${tool}`, { scopeCss: SHEET_CSS });
    const pressed = info.ariaPressed === "true";
    if (pressed !== want) {
      await realClickIn(driver, `
        const el = __orgResolve([{text: ${JSON.stringify(tool)}}], ${JSON.stringify(SHEET_CSS)});
        return __orgInfo(el);`, `tool:${tool}`);
    }
    await waitFor(async () => {
      const now = await resolveInfo(driver, [{ text: tool }], SHEET_CSS).catch(() => null);
      return (now?.ariaPressed === "true") === want;
    }, 10_000, `tool ${tool} pressed=${want}`);
  }
}

async function setScopeGlobal(driver) {
  const info = await resolveInfo(driver, UI.scopeGlobal, SHEET_CSS).catch(() => null);
  if (!info?.found) throw await gap(driver, "scope-global", "Global scope control not found in editor sheet");
  if (info.ariaPressed === "true" || info.ariaChecked === "true") return;
  await realClickIn(driver, `
    const el = __orgResolve([{text: "Global"}], ${JSON.stringify(SHEET_CSS)});
    return __orgInfo(el);`, "scope-global");
  await waitFor(async () => {
    const now = await resolveInfo(driver, UI.scopeGlobal, SHEET_CSS).catch(() => null);
    return now?.ariaPressed === "true" || now?.ariaChecked === "true";
  }, 10_000, "Global scope selected");
}

async function setModelPin(driver, modelId) {
  // Advanced section is collapsed on create; open it before touching the pin.
  const adv = await driver.evaluate(`(() => {
    const t = document.querySelector(".ext-sheet-advanced-toggle");
    return t ? { expanded: t.getAttribute("aria-expanded") } : null;
  })()`).catch(() => null);
  if (adv && adv.expanded !== "true") {
    await realClickIn(driver, `
      const el = document.querySelector(".ext-sheet-advanced-toggle");
      return __orgInfo(el);`, "advanced-toggle");
  }
  await waitResolved(driver, UI.modelField, "agent-model-pin-field", { scopeCss: SHEET_CSS });
  await realClickIn(driver, `
    const field = __orgResolve(${JSON.stringify(UI.modelField)}, ${JSON.stringify(SHEET_CSS)});
    const el = field?.querySelector("button[aria-label='Model']") ?? field;
    return __orgInfo(el);`, "model-pin-trigger");
  // Anchored menu: optional filter input, then options labelled by model id.
  const search = await resolveInfo(driver, [{ aria: "Filter models" }]).catch(() => null);
  if (search?.found) {
    await fillCandidate(driver, [{ aria: "Filter models" }], modelId, "model-pin-search");
  }
  const optionExpr = `
    const opts = Array.from(document.querySelectorAll(".provider-service-menu [role='option'], .provider-service-menu button"));
    const hit = opts.find((o) => (o.querySelector(".provider-service-option-label")?.textContent?.trim() ?? o.textContent?.trim()) === ${JSON.stringify(modelId)});
    return __orgInfo(hit ?? null);`;
  await realClickIn(driver, optionExpr, `model-pin-option:${modelId}`);
}

export async function createAgentViaUi(driver, def) {
  await clickCandidate(driver, UI.newAgent, "agent-add-button");
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet");
  await fillCandidate(driver, UI.fieldName, def.name, "agent-name-input", { scopeCss: SHEET_CSS });
  await fillCandidate(driver, UI.fieldDescription, def.description, "agent-description-input", { scopeCss: SHEET_CSS });
  await fillCandidate(driver, UI.fieldPrompt, def.prompt, "agent-prompt-input", { scopeCss: SHEET_CSS });
  // ID last: while the peer id field is untouched the editor suggests it from
  // the name on every name edit.
  await fillCandidate(driver, UI.fieldId, def.id, "agent-id-input", { scopeCss: SHEET_CSS });
  await setScopeGlobal(driver);
  await setToolsViaUi(driver, def.tools);
  if (def.modelId) await setModelPin(driver, def.modelId);
  await clickCandidate(driver, UI.saveButton, "agent-editor-save", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, UI_TIMEOUT, `editor sheet closed after saving ${def.id}`);
  const expectedMeta = `tools: ${def.tools.length ? def.tools.join(", ") : "none"}`;
  try {
    await waitFor(async () => {
      const text = await driver.evaluate(
        `document.querySelector(${JSON.stringify(ROW_CSS(def.id))})?.textContent?.trim() ?? ""`,
      ).catch(() => "");
      return text.includes(expectedMeta);
    }, UI_TIMEOUT, `agent row ${def.id} with "${expectedMeta}"`);
  } catch {
    throw await gap(driver, `agent-row-${def.id}`, `saved row missing or tools meta is not "${expectedMeta}"`);
  }
}

// ---------------------------------------------------------------------------
// Organization section
// ---------------------------------------------------------------------------
async function chooseOrganizationParent(driver, childId, parentId, parentLabel = null) {
  const parent = parentId ? Object.values(AGENTS).find((a) => a.id === parentId) : null;
  const optionLabel = parentLabel ?? (parent ? parent.name : "No parent (root)");
  const wrapperCss = `[data-testid="agent-org-parent-${childId}"]`;
  await waitResolved(driver, UI.orgParentWrapper(childId), `agent-org-parent-${childId}`);
  await realClickIn(driver, `
    const wrap = document.querySelector(${JSON.stringify(wrapperCss)});
    if (!wrap) return null;
    wrap.scrollIntoView({ block: "center" });
    const el = wrap.querySelector("button.settings-menu-select-trigger") ?? wrap;
    return __orgInfo(el);`, `org-parent-trigger:${childId}`);
  await realClickIn(driver, `
    const opts = Array.from(document.querySelectorAll(".settings-menu-select-menu [role='option'], .settings-menu-select-menu button"));
    const hit = opts.find((o) => (o.querySelector(".settings-menu-select-option-label")?.textContent?.trim() ?? o.textContent?.trim()) === ${JSON.stringify(optionLabel)});
    return __orgInfo(hit ?? null);`, `org-parent-option:${optionLabel}`);
}

export async function setOrganizationParent(driver, childId, parentId, parentLabel = null) {
  await chooseOrganizationParent(driver, childId, parentId, parentLabel);
  await realClickIn(driver, `
    const el = __orgResolve(${JSON.stringify(UI.orgSave)}, null);
    return __orgInfo(el);`, "agent-org-save");
  await waitFor(async () => {
    const info = await resolveInfo(driver, UI.orgSave).catch(() => null);
    return Boolean(info?.found && info.disabled);
  }, UI_TIMEOUT, "organization save settled (button re-disabled)");
}

/** The trigger label currently shown for one organization child row. */
export async function readOrganizationParent(driver, childId) {
  return driver.evaluate(
    `document.querySelector(${JSON.stringify(`[data-testid="agent-org-parent-${childId}"]`)})?.textContent?.trim().replace(/\\s+/g, " ") ?? ""`,
  ).catch(() => "");
}

/**
 * Attempt a cycle-forming parent choice and capture how the product rejects
 * it. Production behavior (agent-organization-model.ts parentChoicesFor +
 * AgentAgentsPage orgIssues): cycle-forming options stay offered, the issue
 * list renders under the section, and Save stays disabled. The draft is
 * always cancelled afterwards so the stored organization is untouched; if
 * no rejection is visible this raises instead of passing silently.
 */
export async function attemptOrganizationCycle(driver, childId, parentId) {
  await chooseOrganizationParent(driver, childId, parentId);
  let issueText = "";
  let saveDisabled = null;
  try {
    await waitFor(async () => {
      const state = await driver.evaluate(`(() => ({
        issue: document.querySelector("[data-testid='agent-org-issues']")?.textContent?.trim().replace(/\\s+/g, " ") ?? "",
        saveDisabled: document.querySelector("[data-testid='agent-org-save']")?.closest("button")?.disabled ?? null,
      }))()`).catch(() => null);
      issueText = state?.issue ?? "";
      saveDisabled = state?.saveDisabled ?? null;
      return Boolean(issueText);
    }, 10_000, "organization cycle issue rendered");
  } catch { /* captured state below decides; cancel still runs */ }
  await clickCandidate(driver, UI.orgCancel, "agent-org-cancel-cycle");
  await waitFor(async () => {
    const gone = await driver.evaluate(`!document.querySelector("[data-testid='agent-org-issues']")`).catch(() => false);
    return Boolean(gone);
  }, 10_000, "organization cycle draft cancelled (issue cleared)");
  if (!issueText || saveDisabled !== true) {
    throw await gap(driver, "agent-org-cycle-rejected",
      `cycle-forming choice was not rejected in the UI: issue=${JSON.stringify(issueText)} saveDisabled=${JSON.stringify(saveDisabled)}`);
  }
  return { issueText, saveDisabled };
}

// ---------------------------------------------------------------------------
// Agent rows: enable toggle + armed delete
// ---------------------------------------------------------------------------
/** Current enable-switch state of one agent row (null until the row renders). */
export async function readAgentEnabled(driver, id) {
  const state = await driver.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(ROW_CSS(id))});
    const sw = row?.querySelector("[role='switch']");
    return sw ? sw.getAttribute("aria-checked") : null;
  })()`).catch(() => null);
  return state === null || state === undefined ? null : state === "true";
}

/** Visible text of one agent row ("" until the row renders). */
export async function agentRowText(driver, id) {
  return driver.evaluate(
    `document.querySelector(${JSON.stringify(ROW_CSS(id))})?.textContent?.trim().replace(/\\s+/g, " ") ?? ""`,
  ).catch(() => "");
}

export async function setAgentEnabled(driver, def, enabled) {
  const read = () => driver.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(ROW_CSS(def.id))});
    const sw = row?.querySelector("[role='switch']");
    return sw ? { checked: sw.getAttribute("aria-checked"), label: sw.getAttribute("aria-label") } : null;
  })()`).catch(() => null);
  let before = await read();
  if (!before) {
    try {
      await waitFor(async () => { before = await read(); return Boolean(before); }, UI_TIMEOUT, `agent row ${def.id} enable switch rendered`);
    } catch {
      throw await gap(driver, `agent-row-${def.id}-toggle`, "enable switch not found in agent row");
    }
  }
  if ((before.checked === "true") !== enabled) {
    await realClickIn(driver, `
      const row = document.querySelector(${JSON.stringify(ROW_CSS(def.id))});
      const el = row?.querySelector("[role='switch']");
      return __orgInfo(el);`, `agent-toggle:${def.id}`);
  }
  try {
    await waitFor(async () => (await read())?.checked === String(enabled), UI_TIMEOUT, `agent ${def.id} enabled=${enabled}`);
  } catch {
    throw await gap(driver, `agent-toggle-${def.id}`, `switch did not settle to aria-checked=${enabled}`);
  }
}

export async function deleteAgentViaUi(driver, def) {
  const rowGone = async () => Boolean(await driver.evaluate(
    `!document.querySelector(${JSON.stringify(ROW_CSS(def.id))})`,
  ).catch(() => false));
  const menuTrigger = [{ ariaContains: `Agent actions for ${def.name}` }];
  await realClickIn(driver, `
    const row = document.querySelector(${JSON.stringify(ROW_CSS(def.id))});
    const el = row?.querySelector("button[aria-label^='Agent actions for']");
    return __orgInfo(el);`, `agent-row-menu:${def.id}`);
  void menuTrigger;
  await clickCandidate(driver, UI.deleteMenuItem, `agent-row-delete:${def.id}`);
  // Armed delete: the first click arms in place ("Click again to delete")
  // for a short safety window, then the arm expires on its own. Confirm
  // promptly inside that window; waiting out a long grace first would let
  // the arm lapse and the item would revert to plain "Delete".
  let gone = false;
  try {
    await waitFor(rowGone, 1_200, `agent row ${def.id} removed after first delete click`);
    gone = true;
  } catch { /* armed state expected; confirm below */ }
  if (!gone) {
    const confirm = await resolveInfo(driver, UI.confirmDelete).catch(() => null);
    if (confirm?.found) {
      await clickCandidate(driver, UI.confirmDelete, "agent-row-delete-confirm");
    } else {
      await realClickIn(driver, `
        const row = document.querySelector(${JSON.stringify(ROW_CSS(def.id))});
        const el = row?.querySelector("button[aria-label^='Agent actions for']");
        return __orgInfo(el);`, `agent-row-menu-reopen:${def.id}`);
      await clickCandidate(driver, UI.confirmDelete, "agent-row-delete-confirm", { timeoutMs: 2_000 });
    }
    try {
      await waitFor(rowGone, UI_TIMEOUT, `agent row ${def.id} removed after confirm`);
      gone = true;
    } catch { /* fall through to gap below */ }
  }
  if (!gone) throw await gap(driver, `agent-row-${def.id}-delete`, "row still present after armed-delete confirmation");
}

// ---------------------------------------------------------------------------
// Builtin "Copy as mine": copies a builtin definition into a blank create
// editor whose id field is CLEARED for the user to fill (AgentAgentsPage
// copyBuiltin). The copied name/description/prompt/tools arrive prefilled;
// we only supply the new id and the Global scope, then verify by reopening.
// ---------------------------------------------------------------------------
export async function copyAgentViaUi(driver, sourceId, newId) {
  await clickCandidate(driver, [{ testid: `agent-copy-${sourceId}` }], `agent-copy-${sourceId}`);
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet (copy)");
  const idBefore = await resolveInfo(driver, UI.fieldId, SHEET_CSS).catch(() => null);
  if (!idBefore || idBefore.value !== "") {
    throw await gap(driver, `agent-copy-${sourceId}-id-cleared`, `copy editor id field must start cleared; saw ${JSON.stringify(idBefore?.value ?? null)}`);
  }
  const promptAtCopy = (await resolveInfo(driver, UI.fieldPrompt, SHEET_CSS).catch(() => null))?.value ?? "";
  if (!promptAtCopy) {
    throw await gap(driver, `agent-copy-${sourceId}-prefill`, "copy editor prompt field was not prefilled from the builtin");
  }
  await fillCandidate(driver, UI.fieldId, newId, "agent-id-input", { scopeCss: SHEET_CSS });
  await setScopeGlobal(driver);
  await clickCandidate(driver, UI.saveButton, "agent-editor-save", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, 30_000, `copy editor closed after saving ${newId}`);
  const rowCss = `[data-testid="agent-row-${newId}"]`;
  let rowText = "";
  try {
    await waitFor(async () => {
      rowText = await driver.evaluate(`document.querySelector(${JSON.stringify(rowCss)})?.textContent?.trim() ?? ""`).catch(() => "");
      return Boolean(rowText);
    }, 30_000, `copied agent row ${newId}`);
  } catch {
    throw await gap(driver, `agent-row-${newId}`, "copied agent row missing after save");
  }
  return { rowText, promptAtCopy };
}

/** Open an existing agent in the editor sheet via its row edit button. */
export async function openAgentEditor(driver, id) {
  await realClickIn(driver, `
    const row = document.querySelector(${JSON.stringify(`[data-testid="agent-row-${id}"]`)});
    const el = row?.querySelector(${JSON.stringify(`[data-testid="agent-edit-${id}"]`)});
    return __orgInfo(el ?? null);`, `agent-edit-${id}`);
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet (open)");
}

/**
 * Edit an existing agent through the same editor sheet createAgentViaUi
 * drives: open the row, fill only the fields present in `changes`
 * (description/prompt/tools/modelId), save, and verify the row's tools meta
 * when tools changed. Scope and id are left as stored (the sheet renders
 * scope static in edit mode).
 */
export async function editAgentViaUi(driver, id, changes) {
  await openAgentEditor(driver, id);
  if (changes.description !== undefined) {
    await fillCandidate(driver, UI.fieldDescription, changes.description, "agent-description-input", { scopeCss: SHEET_CSS });
  }
  if (changes.prompt !== undefined) {
    await fillCandidate(driver, UI.fieldPrompt, changes.prompt, "agent-prompt-input", { scopeCss: SHEET_CSS });
  }
  if (changes.tools !== undefined) await setToolsViaUi(driver, changes.tools);
  if (changes.modelId) await setModelPin(driver, changes.modelId);
  await clickCandidate(driver, UI.saveButton, "agent-editor-save", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, UI_TIMEOUT, `editor sheet closed after editing ${id}`);
  if (changes.tools !== undefined) {
    const expectedMeta = `tools: ${changes.tools.length ? changes.tools.join(", ") : "none"}`;
    try {
      await waitFor(async () => (await agentRowText(driver, id)).includes(expectedMeta), UI_TIMEOUT, `agent row ${id} with "${expectedMeta}"`);
    } catch {
      throw await gap(driver, `agent-row-${id}`, `edited row missing or tools meta is not "${expectedMeta}"`);
    }
  }
}

/** Reopen an agent in the editor, read its prompt field, cancel back out. */
export async function reopenAgentPrompt(driver, id) {
  await openAgentEditor(driver, id);
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet (reopen)");
  const info = await resolveInfo(driver, UI.fieldPrompt, SHEET_CSS).catch(() => null);
  const prompt = info?.value ?? "";
  await clickCandidate(driver, UI.cancelButton, "agent-editor-cancel", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, 30_000, "editor sheet closed after cancel (reopen check)");
  return prompt;
}

/**
 * The settings page diagnostics note: visible count text plus the tooltip
 * title carrying one `path: message` line per diagnostic (AgentAgentsPage
 * renders exactly those two surfaces). Null until the note renders.
 */
export async function readAgentDiagnostics(driver) {
  return driver.evaluate(`(() => {
    const hit = Array.from(document.querySelectorAll("p.agent-capability-scope-note"))
      .find((el) => (el.textContent ?? "").includes("agent definition notice"));
    return hit ? { noteText: (hit.textContent ?? "").trim(), title: hit.getAttribute("title") ?? "" } : null;
  })()`).catch(() => null);
}

/** Label currently shown by the settings-page project picker trigger. */
export async function readSettingsProjectLabel(driver) {
  return driver.evaluate(
    `document.querySelector(".agent-capability-project-select button.settings-menu-select-trigger")?.textContent?.trim().replace(/\\s+/g, " ") ?? ""`,
  ).catch(() => "");
}

/** Switch the settings-page project view via its AgentProjectPicker menu. */
export async function selectSettingsProject(driver, label) {
  await realClickIn(driver, `
    const el = document.querySelector(".agent-capability-project-select button.settings-menu-select-trigger")
      ?? document.querySelector(".agent-capability-project-picker button");
    return __orgInfo(el ?? null);`, "settings-project-picker-trigger");
  await realClickIn(driver, `
    const opts = Array.from(document.querySelectorAll(".settings-menu-select-menu [role='option'], .settings-menu-select-menu button"));
    const hit = opts.find((o) => (o.querySelector(".settings-menu-select-option-label")?.textContent?.trim() ?? o.textContent?.trim()) === ${JSON.stringify(label)});
    return __orgInfo(hit ?? null);`, `settings-project-option:${label}`);
}

// ---------------------------------------------------------------------------
// Composer pickers + sessions
// ---------------------------------------------------------------------------
/**
 * Open the composer agent picker, read every rendered option id/text, then
 * close the menu by toggling the chip again (ComposerAgentPicker toggles
 * open state on chip click). Presence/absence assertions read this DOM.
 */
export async function listComposerAgentOptions(driver) {
  await clickCandidate(driver, UI.agentChip, "composer-agent-picker");
  let options = [];
  try {
    await waitFor(async () => {
      options = await driver.evaluate(
        `Array.from(document.querySelectorAll("[data-testid^='composer-agent-option-']")).map((el) => ({
          id: el.getAttribute("data-testid").slice("composer-agent-option-".length),
          text: (el.textContent ?? "").trim().replace(/\\s+/g, " "),
        }))`,
      ).catch(() => []);
      return options.length > 0;
    }, UI_TIMEOUT, "composer agent options rendered");
  } catch {
    throw await gap(driver, "composer-agent-options", "no composer agent options rendered");
  }
  await clickCandidate(driver, UI.agentChip, "composer-agent-picker-close");
  await waitFor(async () => {
    const count = await driver.evaluate(`document.querySelectorAll("[data-testid^='composer-agent-option-']").length`).catch(() => -1);
    return count === 0;
  }, 10_000, "composer agent menu closed");
  return options;
}

export async function pickAgentInComposer(driver, def) {
  await clickCandidate(driver, UI.agentChip, "composer-agent-picker");
  await clickCandidate(driver, UI.agentOption(def.id), `composer-agent-option-${def.id}`);
  await waitFor(async () => {
    const info = await resolveInfo(driver, UI.agentChip).catch(() => null);
    return Boolean(info && ((info.ariaLabel ?? "").includes(def.name) || (info.text ?? "").includes(def.name)));
  }, UI_TIMEOUT, `composer chip shows ${def.name}`);
}

export async function pickModelInComposer(driver, modelId) {
  await clickCandidate(driver, UI.modelChip, "composer-model-chip");
  const optionCandidates = [{ css: "button.composer-model-option" }];
  let options = await driver.evaluate(
    `Array.from(document.querySelectorAll("button.composer-model-option")).map((o) => o.getAttribute("title") ?? o.textContent?.trim() ?? "")`,
  ).catch(() => []);
  const hasOption = () => options.some((t) => t === modelId || t.includes(modelId));
  if (!hasOption()) {
    // The menu renders portaled at the origin until its anchor pass runs;
    // wait condition-wise for the search input to be hit-testable before
    // reading options or filling, otherwise the fill is silently skipped
    // and only recents are ever seen.
    await waitResolved(driver, [{ aria: "Search models" }], "composer-model-search", { timeoutMs: 10_000 }).catch(() => null);
    const search = await resolveInfo(driver, [{ aria: "Search models" }]).catch(() => null);
    if (search?.found) {
      await fillCandidate(driver, [{ aria: "Search models" }], modelId, "composer-model-search");
      options = await driver.evaluate(
        `Array.from(document.querySelectorAll("button.composer-model-option")).map((o) => o.getAttribute("title") ?? o.textContent?.trim() ?? "")`,
      ).catch(() => options);
    }
  }
  if (!hasOption()) {
    const expander = await resolveInfo(driver, [{ text: "Other models" }]).catch(() => null);
    if (expander?.found) await clickCandidate(driver, [{ text: "Other models" }], "composer-model-other");
    try {
      await waitFor(async () => {
        options = await driver.evaluate(
          `Array.from(document.querySelectorAll("button.composer-model-option")).map((o) => o.getAttribute("title") ?? o.textContent?.trim() ?? "")`,
        ).catch(() => []);
        return hasOption();
      }, 10_000, `composer model option ${modelId}`);
    } catch {
      throw await gap(driver, "composer-model-option", `no model option titled ${modelId}; saw ${JSON.stringify(options).slice(0, 400)}`);
    }
  }
  void optionCandidates;
  await realClickIn(driver, `
    const opts = Array.from(document.querySelectorAll("button.composer-model-option"));
    const hit = opts.find((o) => { const t = o.getAttribute("title") ?? ""; return t === ${JSON.stringify(modelId)} || t.includes(${JSON.stringify(modelId)}); });
    return __orgInfo(hit ?? null);`, `composer-model-option:${modelId}`);
  await waitFor(async () => {
    const info = await resolveInfo(driver, UI.modelChip).catch(() => null);
    return Boolean(info && ((info.ariaLabel ?? "") + " " + (info.text ?? "")).includes(modelId));
  }, UI_TIMEOUT, `composer model chip shows ${modelId}`);
}

export async function listSessionIds(driver) {
  const result = await driver.invoke("window.piDesktop.channels.invoke.sessionList");
  const sessions = Array.isArray(result) ? result : (result?.sessions ?? []);
  return sessions.map((s) => s?.id).filter(Boolean);
}

export async function newSession(driver) {
  const before = new Set(await listSessionIds(driver).catch(() => []));
  await clickCandidate(driver, UI.newTask, "new-task");
  await waitResolved(driver, UI.composer, "composer (new session)");
  return before;
}

export async function discoverNewSession(driver, beforeIds, timeoutMs = 30_000) {
  let found = null;
  await waitFor(async () => {
    const ids = await listSessionIds(driver).catch(() => []);
    found = ids.find((id) => !beforeIds.has(id)) ?? null;
    return Boolean(found);
  }, timeoutMs, "new session appeared in session list");
  return found;
}

// ---------------------------------------------------------------------------
// Subagent dock observation (caller owns the fixture hold lifecycle)
// ---------------------------------------------------------------------------
export async function dockObserve(driver, expectedTabText) {
  await waitResolved(driver, UI.dock, "subagent-dock");
  const header = await resolveInfo(driver, UI.dockHeaderToggle).catch(() => null);
  if (header?.ariaExpanded !== "true") {
    await clickCandidate(driver, UI.dockHeaderToggle, "subagent-dock-toggle");
  }
  const readRows = () => driver.evaluate(`Array.from(document.querySelectorAll(".subagent-dock-row")).map((row, i) => ({
    index: i,
    depth: Number(row.getAttribute("data-depth") ?? -1),
    kind: row.getAttribute("data-kind"),
    text: (row.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 240),
  }))`).catch(() => []);
  let rows = [];
  try {
    await waitFor(async () => { rows = await readRows(); return rows.length >= 2; }, UI_TIMEOUT, "dock shows at least two rows");
  } catch {
    throw await gap(driver, "subagent-dock-rows", `expected >=2 rows, saw ${JSON.stringify(rows)}`);
  }
  const nexusIdx = rows.findIndex((r) => r.text.includes("Coordinate the fixture read"));
  const inspectorIdx = rows.findIndex((r) => r.text.includes("Read the fixture note") && !r.text.includes("directly"));
  if (nexusIdx < 0 || inspectorIdx < 0 || !(rows[nexusIdx].depth < rows[inspectorIdx].depth) || nexusIdx > inspectorIdx) {
    throw await gap(driver, "subagent-dock-hierarchy", `nexus/inspector depth or order wrong: ${JSON.stringify(rows)}`);
  }
  // Collapse the nexus branch: the inspector row must disappear; expand: returns.
  const clickBranch = (titleNeedle) => realClickIn(driver, `
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => (r.textContent ?? "").includes(${JSON.stringify(titleNeedle)}) && !((r.textContent ?? "").includes("directly")));
    const el = row?.querySelector(".subagent-dock-branch-toggle");
    return __orgInfo(el ?? null);`, `dock-branch-toggle:${titleNeedle}`);
  await clickBranch("Coordinate the fixture read");
  await waitFor(async () => {
    const now = await readRows();
    return !now.some((r) => r.text.includes("Read the fixture note") && !r.text.includes("directly"));
  }, 10_000, "inspector row hidden after collapsing nexus branch");
  await clickBranch("Coordinate the fixture read");
  await waitFor(async () => {
    const now = await readRows();
    return now.some((r) => r.text.includes("Read the fixture note") && !r.text.includes("directly"));
  }, 10_000, "inspector row back after expanding nexus branch");
  // Open the inspector transcript tab from its dock row.
  await realClickIn(driver, `
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => (r.textContent ?? "").includes("Read the fixture note") && !((r.textContent ?? "").includes("directly")));
    const el = row?.querySelector(".subagent-dock-row-main") ?? row;
    return __orgInfo(el ?? null);`, "dock-inspector-row-main");
  try {
    await waitFor(async () => {
      const text = await driver.evaluate(
        `document.querySelector("[data-testid='subagent-transcript-tab']")?.textContent ?? ""`,
      ).catch(() => "");
      return text.includes(expectedTabText);
    }, UI_TIMEOUT, "subagent transcript tab shows inspector report");
  } catch {
    throw await gap(driver, "subagent-transcript-tab", `tab did not show "${expectedTabText}"`);
  }
  return { rows };
}

// ---------------------------------------------------------------------------
// Deep-chain / dock-control helpers (S7/S8/S9). These generalize the S1 dock
// reader above: same `.subagent-dock-row` + `data-depth` seam, any depth.
// ---------------------------------------------------------------------------

/** Live dock rows (index/depth/kind/title text) in DOM order; [] when hidden. */
export async function readDockRows(driver) {
  return driver.evaluate(`Array.from(document.querySelectorAll(".subagent-dock-row")).map((row, i) => ({
    index: i,
    depth: Number(row.getAttribute("data-depth") ?? -1),
    kind: row.getAttribute("data-kind"),
    text: (row.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 240),
  }))`).catch(() => []);
}

async function expandDock(driver) {
  await waitResolved(driver, UI.dock, "subagent-dock");
  const header = await resolveInfo(driver, UI.dockHeaderToggle).catch(() => null);
  if (header?.ariaExpanded !== "true") {
    await clickCandidate(driver, UI.dockHeaderToggle, "subagent-dock-toggle");
  }
}

/**
 * Generalized S1 dock observation for a linear chain: wait until at least
 * `rowCount` rows render, assert depth is non-decreasing in DOM order, and
 * (when titles are given) that the first `titles.length` row texts contain
 * the expected titles in order. Returns the rows that satisfied the wait.
 */
export async function dockObserveChain(driver, { titles = [], rowCount = titles.length, timeoutMs = UI_TIMEOUT } = {}) {
  await expandDock(driver);
  let rows = [];
  try {
    await waitFor(async () => {
      rows = await readDockRows(driver);
      return rows.length >= rowCount;
    }, timeoutMs, `dock shows at least ${rowCount} rows`);
  } catch {
    throw await gap(driver, "subagent-dock-rows", `expected >=${rowCount} rows, saw ${JSON.stringify(rows)}`);
  }
  const depths = rows.map((r) => r.depth);
  const monotonic = depths.every((d, i) => i === 0 || d >= depths[i - 1]);
  if (!monotonic) {
    throw await gap(driver, "subagent-dock-depth", `dock depths not non-decreasing: ${JSON.stringify(rows)}`);
  }
  titles.forEach((title, i) => {
    if (!rows[i]?.text?.includes(title)) {
      throw new Error(`dock row ${i} should contain "${title}" (saw: ${JSON.stringify(rows.map((r) => r.text))})`);
    }
  });
  return { rows };
}

/** Wait until the dock is fully collapsed away (no rows, dock unmounted). */
export async function dockWaitEmpty(driver, timeoutMs = 30_000) {
  await waitFor(async () => (await readDockRows(driver)).length === 0, timeoutMs, "dock empty (no active rows)");
}

/**
 * Probe a dock row's per-row Stop button (SubagentStopButton compact:
 * `button.stop-btn`, aria-label "Stop <name>"). Returns null when the row
 * or its stop control is absent — the caller records NOT RUN for that
 * segment instead of substituting an IPC call.
 */
export async function probeDockRowStop(driver, titleText) {
  const info = await driver.evaluate(`(() => { ${RESOLVER}
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => (r.textContent ?? "").includes(${JSON.stringify(titleText)}));
    if (!row) return null;
    const btn = row.querySelector("button.stop-btn, button[aria-label^='Stop']");
    return __orgInfo(btn ?? null);
  })()`).catch(() => null);
  return info?.found ? info : null;
}

/** Real CDP click on a dock row's Stop button (row found by title text). */
export async function clickDockRowStop(driver, titleText) {
  // Rows exist in the DOM while the dock is collapsed, but the collapsed
  // clip makes them non-hit-testable; expand first (the S1 dock path).
  await expandDock(driver).catch(() => null);
  await realClickIn(driver, `
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => (r.textContent ?? "").includes(${JSON.stringify(titleText)}));
    const el = row?.querySelector("button.stop-btn, button[aria-label^='Stop']");
    return __orgInfo(el ?? null);`, `dock-row-stop:${titleText}`);
}

/**
 * Open a subagent transcript tab. Prefers the dock row's main action (the
 * S1 path); falls back to the settled task card in the transcript (the
 * post-restart S9 path, where no dock exists).
 */
export async function openSubagentTabByTitle(driver, titleText) {
  const dockRow = await driver.evaluate(
    `Boolean(Array.from(document.querySelectorAll(".subagent-dock-row")).find((r) => (r.textContent ?? "").includes(${JSON.stringify(titleText)})))`,
  ).catch(() => false);
  if (dockRow) {
    await expandDock(driver);
    await realClickIn(driver, `
      const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
      const row = rows.find((r) => (r.textContent ?? "").includes(${JSON.stringify(titleText)}));
      const el = row?.querySelector(".subagent-dock-row-main") ?? row;
      return __orgInfo(el ?? null);`, `dock-row-open:${titleText}`);
  } else {
    await realClickIn(driver, `
      const cards = Array.from(document.querySelectorAll(".subagent-task"));
      const card = cards.find((c) => (c.textContent ?? "").includes(${JSON.stringify(titleText)}));
      const el = card?.querySelector(".subagent-task-card");
      return __orgInfo(el ?? null);`, `task-card-open:${titleText}`);
  }
  await waitResolved(driver, UI.subagentTab, "subagent-transcript-tab (open by title)");
}

const PANEL_SCOPE = '[data-testid="subagent-transcript-tab"]';

/** Visible text of the open subagent transcript panel ("" until mounted). */
export async function subagentPanelText(driver) {
  return driver.evaluate(
    `document.querySelector(${JSON.stringify(PANEL_SCOPE)})?.textContent?.trim().replace(/\\s+/g, " ") ?? ""`,
  ).catch(() => "");
}

/**
 * Type into the subagent panel composer (scoped to the transcript tab, so
 * the main composer is never touched). Uses the editor's own insertText
 * command, which fires the same input events real typing produces; the
 * draft mirror (editDraft) observes them.
 */
export async function subagentPanelType(driver, text) {
  await waitResolved(driver, [{ css: `${PANEL_SCOPE} .composer-input[contenteditable="true"]` }], "subagent-panel-composer");
  const typed = await driver.evaluate(`(() => {
    const editor = document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)});
    if (!editor) return false;
    editor.focus();
    document.execCommand("selectAll", false, null);
    return document.execCommand("insertText", false, ${JSON.stringify(text)});
  })()`).catch(() => false);
  if (!typed) throw await gap(driver, "subagent-panel-type", "editor insertText refused");
  await waitFor(async () => {
    const panel = await driver.evaluate(
      `document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)})?.textContent ?? ""`,
    ).catch(() => "");
    return panel.includes(text);
  }, 10_000, "subagent panel composer shows typed text");
}

/** Click the panel composer's Send button by its localized aria-label. */
export async function subagentPanelClickSend(driver, ariaLabel) {
  await clickCandidate(driver, [{ aria: ariaLabel }, { aria: "Send to subagent" }, { aria: "Send" }], `subagent-panel-send:${ariaLabel}`, { scopeCss: PANEL_SCOPE });
}

/**
 * Probe the panel footer's Stop button (shown while running with an empty
 * draft; SubagentTranscriptTab primaryAction). Null when absent.
 */
export async function probeSubagentPanelStop(driver) {
  const info = await driver.evaluate(`(() => { ${RESOLVER}
    const panel = document.querySelector(${JSON.stringify(PANEL_SCOPE)});
    const btn = panel?.querySelector(".subagent-transcript-composer button.stop-btn, .subagent-transcript-composer button[aria-label^='Stop']");
    return __orgInfo(btn ?? null);
  })()`).catch(() => null);
  return info?.found ? info : null;
}

/** Real CDP click on the panel footer's Stop button. */
export async function clickSubagentPanelStop(driver) {
  await realClickIn(driver, `
    const panel = document.querySelector(${JSON.stringify(PANEL_SCOPE)});
    const el = panel?.querySelector(".subagent-transcript-composer button.stop-btn, .subagent-transcript-composer button[aria-label^='Stop']");
    return __orgInfo(el ?? null);`, "subagent-panel-stop");
}

/**
 * Paste an image into the subagent panel composer through a real DOM paste
 * event carrying a File (the same handler the user's clipboard paste hits:
 * TranscriptTab onPaste -> images.paste -> host staging). Waits until the
 * staged-image strip renders the attachment.
 */
export async function subagentPanelPasteImage(driver, pngBase64, name = "chain-test.png") {
  await waitResolved(driver, [{ css: `${PANEL_SCOPE} .composer-input[contenteditable="true"]` }], "subagent-panel-composer (paste)");
  const dispatched = await driver.evaluate(`(() => {
    const editor = document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)});
    if (!editor) return false;
    const binary = atob(${JSON.stringify(pngBase64)});
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], ${JSON.stringify(name)}, { type: "image/png" });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    editor.focus();
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
    return editor.dispatchEvent(event);
  })()`).catch(() => false);
  // dispatchEvent returns false when a handler calls preventDefault — the
  // panel's onPaste does exactly that once it accepts files, so false here
  // means "handled", not "refused". The staged-strip wait below is the
  // real acceptance check.
  void dispatched;
  try {
    await waitFor(async () => Boolean(await driver.evaluate(
      `document.querySelectorAll(${JSON.stringify(`${PANEL_SCOPE} .composer-attachment-image`)}).length > 0`,
    ).catch(() => false)), 15_000, "staged image rendered in subagent panel composer");
  } catch {
    throw await gap(driver, "subagent-panel-paste-image-staged", "pasted image never staged in the panel composer strip");
  }
}

/** Current text of the subagent panel composer editor (draft probe). */
export async function subagentPanelEditorText(driver) {
  return driver.evaluate(
    `document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)})?.textContent ?? ""`,
  ).catch(() => "");
}

export async function saveScreenshot(driver, dir, name) {
  try {
    const png = await driver.captureScreenshot();
    const path = join(dir, name);
    writeFileSync(path, png);
    return path;
  } catch {
    return null;
  }
}
