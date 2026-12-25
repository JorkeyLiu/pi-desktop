// Shared real-DOM settings user path for the main-session self-handoff row.
//
// Extracted from `scripts/e2e-main-self-handoff.mjs` (which keeps its own
// inline copy and stays the baseline runner) so the context-lifecycle
// variants in `scripts/e2e-context-lifecycle.mjs` drive the same rendered
// controls: the Agent settings page's main self-handoff section, its mode
// menu, its numeric field, and the settings secondary window's real close
// control. Session opening goes through the driver's ownership probe, never
// node presence alone.
import { waitFor } from "./wait.mjs";

const SETTINGS_GET = "window.piDesktop.channels.invoke.settingsGet";

/** Open Settings → Agent and wait for the main self-handoff section. */
export async function openMainSettings(current) {
  const has = await current.evaluate(`Boolean(document.querySelector('[data-testid="main-self-handoff-section"]'))`);
  if (!has) {
    await current.evaluate(`document.querySelector('[data-nav="settings"]')?.click()`);
    await waitFor(() => current.evaluate(`Boolean(document.querySelector(".settings-shell, .settings-nav"))`), 30_000, "settings shell rendered");
    const nav = await current.evaluate(`Boolean(document.querySelector('[data-testid="settings-nav-agents"]'))`);
    if (nav) {
      await current.evaluate(`document.querySelector('[data-testid="settings-nav-agents"]')?.click()`);
    } else {
      await current.evaluate(`window.__PI_DESKTOP__?.setSettingsTab?.("agents")`);
    }
  }
  await waitFor(
    () => current.evaluate(`Boolean(document.querySelector('[data-testid="main-self-handoff-section"]'))`),
    30_000,
    "main self-handoff section rendered",
  );
}

/** Pick one option of the main row's mode menu by its visible (en) label. */
export async function pickMainMode(current, label) {
  await current.evaluate(`(() => {
    const section = document.querySelector('[data-testid="main-self-handoff-section"]');
    const trigger = section?.querySelector("button.settings-menu-select-trigger");
    if (!trigger) throw new Error("main self-handoff mode trigger not rendered");
    trigger.scrollIntoView({ block: "center" });
    trigger.click();
  })()`);
  await waitFor(
    () => current.evaluate(`document.querySelectorAll(".settings-menu-select-menu [role='option']").length >= 3`),
    15_000,
    `main mode menu opened (${label})`,
  );
  await current.evaluate(`(() => {
    const options = Array.from(document.querySelectorAll(".settings-menu-select-menu [role='option']"));
    const hit = options.find((o) => (o.textContent ?? "").trim().replace(/\\s+/g, " ").includes(${JSON.stringify(label)}));
    if (!hit) throw new Error("main mode option not offered: " + ${JSON.stringify(label)} + "; saw " + options.map((o) => o.textContent?.trim()).join(" | "));
    hit.click();
  })()`);
}

/**
 * Type into the main row's numeric field and commit on blur, like a user.
 * A lone synthetic "input" event is not adopted by React's controlled number
 * field (the value tracker swallows it), so fire input+change together and
 * the focusout/blur pair, then wait for the DOM draft before blurring.
 */
export async function typeMainValue(current, text) {
  const FIELD = `document.querySelector('[data-testid="main-self-handoff-section"] input.settings-threshold-input[aria-label="Self-handoff threshold"]')`;
  await waitFor(() => current.evaluate(`Boolean(${FIELD})`), 15_000, "main self-handoff numeric field rendered");
  await current.evaluate(`(() => {
    const input = ${FIELD};
    if (!input) throw new Error("main self-handoff numeric field not rendered");
    input.scrollIntoView({ block: "center" });
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, ${JSON.stringify(text)}); else input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await waitFor(
    () => current.evaluate(`${FIELD}?.value === ${JSON.stringify(text)}`),
    15_000,
    `main self-handoff draft adopted (${text})`,
  );
  await current.evaluate(`(() => {
    const input = ${FIELD};
    if (!input) return;
    input.blur();
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
  })()`);
}

export async function mainTriggerLabel(current) {
  return current.evaluate(
    `document.querySelector('[data-testid="main-self-handoff-section"] button.settings-menu-select-trigger .settings-menu-select-trigger-label')?.textContent?.trim() ?? null`,
  );
}

/** The saved `mainSelfHandoff` section read back over the real IPC envelope. */
export async function savedMainSetting(current) {
  const settings = await current.invoke(SETTINGS_GET);
  return settings?.mainSelfHandoff ?? null;
}

/** Wait until the saved section reads back exactly `expected` (deep-equal JSON). */
export async function waitSavedMainSetting(current, expected, label) {
  await waitFor(
    async () => JSON.stringify(await savedMainSetting(current)) === JSON.stringify(expected),
    15_000,
    label,
  );
}

/**
 * Open a session and prove renderer ownership: no secondary-window plate
 * presented, the visible composer and transcript mounted, and the sidebar
 * row (when mounted) active. Also (re)installs the compaction recorder, so
 * callers use this after a genuine renderer reload too.
 */
export async function openSession(current, sessionId, label) {
  await current.selectSession(sessionId);
  try {
    await waitFor(
      async () => {
        const ownership = await current.sessionOwnership(sessionId).catch(() => null);
        return Boolean(ownership)
          && ownership.presentedPlate === null
          && ownership.composerVisible
          && ownership.transcriptPresent
          && (!ownership.sessionRowPresent || ownership.sessionRowActive);
      },
      60_000,
      `${label}: session selected in the renderer`,
    );
  } catch (error) {
    const state = await current.sessionOwnership(sessionId).catch((probeError) => ({ probeError: String(probeError) }));
    console.error(`DEBUG openSession ${JSON.stringify(label)} unmet ownership state=${JSON.stringify(state)}`);
    throw error;
  }
  await current.installCompactionRecorder(sessionId);
}

/**
 * Close the settings secondary window through its own top-right close
 * control (`data-nav="close-secondary"`), the one dismissal path shared
 * with the scrim and Escape, then wait for the presented plate to be gone
 * with the visible composer. (`setSettingsTab(null)` re-opens Settings on
 * the default tab instead of closing anything.)
 */
export async function closeMainSettings(current, sessionId, label) {
  await current.evaluate(`(() => {
    const plate = document.querySelector('[data-secondary-window-root="settings"]');
    const close = plate?.querySelector('[data-nav="close-secondary"]');
    if (!close) throw new Error("settings secondary-window close control not rendered");
    close.scrollIntoView({ block: "center" });
    close.click();
  })()`);
  try {
    await waitFor(
      async () => {
        const ownership = await current.sessionOwnership(sessionId).catch(() => null);
        return Boolean(ownership)
          && ownership.presentedPlate === null
          && ownership.composerVisible
          && ownership.transcriptPresent;
      },
      30_000,
      label,
    );
  } catch (error) {
    const state = await current.sessionOwnership(sessionId).catch((probeError) => ({ probeError: String(probeError) }));
    console.error(`DEBUG closeMainSettings ${JSON.stringify(label)} unmet ownership state=${JSON.stringify(state)}`);
    throw error;
  }
}
