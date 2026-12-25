// Deterministic tests for selectSettingsProject's open-state contract in
// agent-organization-ui.mjs. Fake evaluate-only driver, no Electron, no DOM:
// the state probe, the realClickIn measurement polls, and CDP clicks are
// scripted by shape, mirroring the click-diagnostic test's fake driver.
//
// Regression context (SO-PROJECT-SWITCH, real product): the project trigger
// rect (654,29,107x32) sits under the top-center toast (471,16,258x40).
// The old helper clicked the trigger blindly once; when the preceding
// toggle's toast mounted over the press point between the final hit-test
// verify and pointer delivery, the press landed on DIV.toast, the menu
// never opened (aria-expanded stayed false), and the option resolver
// polled null for 30s. The contract under test: never toggle an
// already-open menu closed, wait for toast-overlap/toggle-busy to clear
// before the one click, and confirm aria-expanded before resolving options.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  selectSettingsProject,
  setAgentEnabled,
  settingsProjectSwitchAction,
  toggleLifecycleComplete,
} from "./agent-organization-ui.mjs";

const TRIGGER_POINT = { x: 707, y: 45 };
const OPTION_POINT = { x: 700, y: 120 };

function cannedInfo(x, y) {
  return {
    found: true,
    x, y, w: 100, h: 32,
    hitOk: true,
    inViewport: true,
    disabled: false,
    pressDisabled: false,
    identity: {
      messageId: null, taskCard: false, panelOpen: false,
      dockRowMain: false, dockRowPresent: false, dockRowKey: null,
    },
    hitChain: [],
  };
}

// Fake driver: readState polls return `state` (with a scripted clearAfter
// for the wait paths); measurement polls return canned hittable infos;
// realClick records and applies the menu toggle a real press would cause
// (unless eatTriggerClick simulates a press intercepted by an overlay).
function fakeDriver({ state = {}, clearAfterPolls = 0, eatTriggerClick = false } = {}) {
  const live = {
    expanded: false, label: "project", toastOverlapsTrigger: false, toggleBusy: false,
    ...state,
  };
  const clicks = [];
  let statePolls = 0;
  return {
    clicks,
    get statePolls() { return statePolls; },
    get live() { return live; },
    async evaluate(script) {
      const s = String(script);
      if (s.includes("toastOverlapsTrigger") && s.includes("aria-expanded")) {
        statePolls += 1;
        if (clearAfterPolls > 0 && statePolls > clearAfterPolls) {
          live.toastOverlapsTrigger = false;
          live.toggleBusy = false;
        }
        return {
          expanded: live.expanded,
          label: live.label,
          toastOverlapsTrigger: live.toastOverlapsTrigger,
          toggleBusy: live.toggleBusy,
          options: live.expanded ? 2 : 0,
        };
      }
      if (s.includes("__orgNoScroll")) {
        if (s.includes("settings-menu-select-option-label")) return cannedInfo(OPTION_POINT.x, OPTION_POINT.y);
        return cannedInfo(TRIGGER_POINT.x, TRIGGER_POINT.y);
      }
      return null;
    },
    async realClick(x, y) {
      clicks.push({ x, y });
      if (x === TRIGGER_POINT.x && y === TRIGGER_POINT.y && !eatTriggerClick) {
        live.expanded = true;
      }
      if (x === OPTION_POINT.x && y === OPTION_POINT.y) {
        live.expanded = false;
      }
    },
  };
}

const triggerClicks = (d) => d.clicks.filter((c) => c.x === TRIGGER_POINT.x && c.y === TRIGGER_POINT.y).length;
const optionClicks = (d) => d.clicks.filter((c) => c.x === OPTION_POINT.x && c.y === OPTION_POINT.y).length;

test("contract: expanded menu is never toggled, toast/busy wait, clear clicks once", () => {
  assert.equal(
    settingsProjectSwitchAction({ expanded: true, toastOverlapsTrigger: true, toggleBusy: true }),
    "already-open",
  );
  assert.equal(
    settingsProjectSwitchAction({ expanded: false, toastOverlapsTrigger: true, toggleBusy: false }),
    "wait-for-clear",
  );
  assert.equal(
    settingsProjectSwitchAction({ expanded: false, toastOverlapsTrigger: false, toggleBusy: true }),
    "wait-for-clear",
  );
  assert.equal(
    settingsProjectSwitchAction({ expanded: false, toastOverlapsTrigger: false, toggleBusy: false }),
    "click-trigger",
  );
});

test("already-open menu: trigger is not clicked, option is clicked directly", async () => {
  const driver = fakeDriver({ state: { expanded: true } });
  await selectSettingsProject(driver, "project-b");
  assert.equal(triggerClicks(driver), 0, "open menu must not be toggled closed");
  assert.equal(optionClicks(driver), 1);
});

test("toast overlapping trigger: waits for clear, then exactly one trigger click", async () => {
  const driver = fakeDriver({ state: { toastOverlapsTrigger: true }, clearAfterPolls: 3 });
  await selectSettingsProject(driver, "project-b");
  assert.ok(driver.statePolls > 3, "state was polled until the toast cleared");
  assert.equal(triggerClicks(driver), 1);
  assert.equal(optionClicks(driver), 1);
});

test("busy toggle: waits for clear (its toast has not been shown yet), then one click", async () => {
  const driver = fakeDriver({ state: { toggleBusy: true }, clearAfterPolls: 2 });
  await selectSettingsProject(driver, "project");
  assert.ok(driver.statePolls > 2, "state was polled until busy cleared");
  assert.equal(triggerClicks(driver), 1);
  assert.equal(optionClicks(driver), 1);
});

test("clear trigger: one click opens the menu, then the option is clicked", async () => {
  const driver = fakeDriver();
  await selectSettingsProject(driver, "project-b");
  assert.equal(triggerClicks(driver), 1);
  assert.equal(optionClicks(driver), 1);
  assert.deepEqual(driver.clicks.map((c) => c.y), [TRIGGER_POINT.y, OPTION_POINT.y]);
});

test("press eaten by an overlay: fails closed reporting the unopened menu, no option click", async () => {
  const driver = fakeDriver({ eatTriggerClick: true });
  await assert.rejects(
    selectSettingsProject(driver, "project-b"),
    /project menu did not open after trigger click.*expanded=false/,
  );
  assert.equal(triggerClicks(driver), 1, "exactly one trigger click, no blind re-toggle");
  assert.equal(optionClicks(driver), 0);
});

test("lifecycle contract: complete only via a post-busy toast seen then dismissed", () => {
  // Busy still active: never complete.
  assert.equal(toggleLifecycleComplete({ sawBusy: true, sawToastAfterBusy: true, fastToast: false, busy: true, toastPresent: false }), false);
  // Toast still present: never complete.
  assert.equal(toggleLifecycleComplete({ sawBusy: true, sawToastAfterBusy: true, fastToast: false, busy: false, toastPresent: true }), false);
  // Busy cleared but no toast seen yet (commit gap): not complete.
  assert.equal(toggleLifecycleComplete({ sawBusy: true, sawToastAfterBusy: false, fastToast: false, busy: false, toastPresent: false }), false);
  // Post-busy toast seen and dismissed, busy clear: complete.
  assert.equal(toggleLifecycleComplete({ sawBusy: true, sawToastAfterBusy: true, fastToast: false, busy: false, toastPresent: false }), true);
  // Busy render never observed, toast seen while idle-once: complete after dismissal.
  assert.equal(toggleLifecycleComplete({ sawBusy: false, sawToastAfterBusy: false, fastToast: true, busy: false, toastPresent: false }), true);
  // Neither busy nor toast ever seen: not complete.
  assert.equal(toggleLifecycleComplete({ sawBusy: false, sawToastAfterBusy: false, fastToast: false, busy: false, toastPresent: false }), false);
});

// Fake driver for setAgentEnabled: switch read/click plus a scripted
// lifecycle (busy -> commit-gap -> toast -> gone) the helper must outwait.
function lifecycleDriver({ checked = true } = {}) {
  const live = { checked };
  const clicks = [];
  let busyPolls = 0, gapPolls = 0, toastPolls = 0, lifePolls = 0;
  return {
    clicks,
    get lifePolls() { return lifePolls; },
    async evaluate(script) {
      const s = String(script);
      if (s.includes("aria-busy") && s.includes("toastPresent")) {
        lifePolls += 1;
        if (busyPolls > 0) { busyPolls -= 1; return { busy: true, toastPresent: false }; }
        if (gapPolls > 0) { gapPolls -= 1; return { busy: false, toastPresent: false }; }
        if (toastPolls > 0) { toastPolls -= 1; return { busy: false, toastPresent: true }; }
        return { busy: false, toastPresent: false };
      }
      if (s.includes("__orgNoScroll")) return cannedInfo(1100, 420);
      if (s.includes("aria-checked")) {
        return { checked: String(live.checked), label: "Toggle Organization Writer" };
      }
      return null;
    },
    async realClick(x, y) {
      clicks.push({ x, y });
      if (x === 1100 && y === 420) {
        live.checked = !live.checked;
        busyPolls = 2; gapPolls = 1; toastPolls = 3;
      }
    },
  };
}

const WRITER = { id: "org-writer" };

test("setAgentEnabled: waits busy -> post-busy toast -> dismissed before returning", async () => {
  const driver = lifecycleDriver({ checked: true });
  await setAgentEnabled(driver, WRITER, false);
  assert.equal(driver.clicks.length, 1, "exactly one switch click");
  // 2 busy + 1 commit-gap + 3 toast + final absent poll: completion must
  // not happen in the gap (that was the SO-PROJECT-SWITCH race).
  assert.ok(driver.lifePolls >= 7, `lifecycle polled through the gap, got ${driver.lifePolls}`);
});

test("setAgentEnabled: already at target state performs no click and no lifecycle wait", async () => {
  const driver = lifecycleDriver({ checked: true });
  await setAgentEnabled(driver, WRITER, true);
  assert.equal(driver.clicks.length, 0);
  assert.equal(driver.lifePolls, 0);
});
