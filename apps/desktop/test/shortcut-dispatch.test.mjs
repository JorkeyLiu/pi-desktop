/**
 * Shortcut dispatch behavior.
 *
 * Drives the real dispatcher the shell calls (`shortcut-dispatch.ts`) with a
 * structural key event and recording effects. Every catalog id is covered by
 * the table below, so a new id without an expected action fails here as well
 * as at the `never` check in the dispatcher.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const {
  KEYBOARD_SHORTCUTS,
  KEYBOARD_SHORTCUT_IDS,
  defaultKeybinding,
} = await import("../../../packages/shared/src/keyboard-shortcuts.ts");
const { APP_MENU_COMMANDS, NATIVE_MENU_ACTIONS } = await import(
  "../../../packages/shared/src/protocol.ts"
);
const { dispatchShortcut } = await import(
  "../src/features/app/shortcut-dispatch.ts"
);

const NAMED = {
  Space: { key: " ", code: "Space" },
  Escape: { key: "Escape", code: "Escape" },
  Enter: { key: "Enter", code: "Enter" },
  Comma: { key: ",", code: "Comma" },
  Period: { key: ".", code: "Period" },
  Equal: { key: "=", code: "Equal" },
  Minus: { key: "-", code: "Minus" },
  BracketLeft: { key: "[", code: "BracketLeft" },
  BracketRight: { key: "]", code: "BracketRight" },
  Slash: { key: "/", code: "Slash" },
  Backslash: { key: "\\", code: "Backslash" },
  Semicolon: { key: ";", code: "Semicolon" },
  Quote: { key: "'", code: "Quote" },
  Backquote: { key: "`", code: "Backquote" },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp" },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown" },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft" },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight" },
};

function keyDescriptor(token) {
  if (/^[A-Z]$/.test(token)) return { key: token.toLowerCase(), code: `Key${token}` };
  if (/^[0-9]$/.test(token)) return { key: token, code: `Digit${token}` };
  if (/^F(?:[1-9]|1[0-2])$/.test(token)) return { key: token, code: token };
  return NAMED[token] ?? { key: token, code: token };
}

/** Build the key event a real browser would emit for `binding`. */
function eventFor(binding, platform, extra = {}) {
  const parts = binding.split("+");
  const event = {
    key: "",
    code: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    prevented: 0,
    preventDefault() {
      this.prevented += 1;
    },
    ...extra,
  };
  for (const modifier of parts.slice(0, -1)) {
    if (modifier === "Mod") {
      if (platform === "darwin") event.metaKey = true;
      else event.ctrlKey = true;
    } else if (modifier === "Ctrl") event.ctrlKey = true;
    else if (modifier === "Alt") event.altKey = true;
    else if (modifier === "Shift") event.shiftKey = true;
  }
  Object.assign(event, keyDescriptor(parts.at(-1)));
  return event;
}

/** Recording effects; every call lands in `calls` in order. */
function createEffects({ voiceConsumes = true } = {}) {
  const calls = [];
  const effects = {
    navigate: (direction) => calls.push(["navigate", direction]),
    runMenuCommand: (command) => calls.push(["runMenuCommand", command]),
    openSearch: () => calls.push(["openSearch"]),
    togglePluginLauncher: () => calls.push(["togglePluginLauncher"]),
    toggleSidebar: () => calls.push(["toggleSidebar"]),
    toggleWorkPanel: () => calls.push(["toggleWorkPanel"]),
    abort: () => calls.push(["abort"]),
    nativeMenuAction: (action) => calls.push(["nativeMenuAction", action]),
    runVoice: (id) => {
      calls.push(["runVoice", id]);
      return voiceConsumes;
    },
    executePluginCommand: (command) => calls.push(["executePluginCommand", command]),
  };
  return { calls, effects };
}

function dispatch(event, { keybindings, platform = "darwin", pluginShortcuts = [], effects }) {
  return dispatchShortcut({
    event,
    keybindings,
    platform,
    pluginShortcuts,
    effects,
  });
}

const shortcut = (id) => KEYBOARD_SHORTCUTS.find((candidate) => candidate.id === id);

/** The one action each catalog id must run, by effect name and argument. */
const EXPECTED = {
  navigateBack: [["navigate", "back"]],
  navigateForward: [["navigate", "forward"]],
  newTask: [["runMenuCommand", "newTask"]],
  openProject: [["runMenuCommand", "openProject"]],
  openSettings: [["runMenuCommand", "openSettings"]],
  openSearch: [["openSearch"]],
  openCommandPalette: [["openSearch"]],
  openPluginLauncher: [["togglePluginLauncher"]],
  toggleSidebar: [["toggleSidebar"]],
  openWorkPanel: [["toggleWorkPanel"]],
  abort: [["abort"]],
  toggleWindow: [["nativeMenuAction", "toggleMainWindow"]],
  resetZoom: [["nativeMenuAction", "resetZoom"]],
  zoomIn: [["nativeMenuAction", "zoomIn"]],
  zoomOut: [["nativeMenuAction", "zoomOut"]],
  toggleFullScreen: [["nativeMenuAction", "toggleFullScreen"]],
  voiceToggle: [["runVoice", "voiceToggle"]],
  voiceCancel: [["runVoice", "voiceCancel"]],
};

test("every catalog id runs exactly its expected action", () => {
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...KEYBOARD_SHORTCUT_IDS].sort());
  for (const platform of ["darwin", "win32", "linux"]) {
    for (const id of KEYBOARD_SHORTCUT_IDS) {
      const definition = shortcut(id);
      const binding = defaultKeybinding(definition, platform);
      const event = eventFor(binding, platform);
      const { calls, effects } = createEffects();
      const handled = dispatch(event, { platform, effects });
      assert.equal(handled, id, `${id} (${platform}) should be handled`);
      assert.deepEqual(calls, EXPECTED[id], `${id} (${platform}) effect`);
      assert.equal(event.prevented, 1, `${id} (${platform}) must prevent the default once`);
    }
  }
});

test("menu commands reuse the allowlisted command and the window toggle never closes", () => {
  for (const [id, expected] of Object.entries(EXPECTED)) {
    const [effect, argument] = expected[0];
    if (effect === "runMenuCommand") {
      assert.ok(APP_MENU_COMMANDS.includes(argument), `${id} command is allowlisted`);
    }
    if (effect === "nativeMenuAction") {
      assert.ok(NATIVE_MENU_ACTIONS.includes(argument), `${id} action is allowlisted`);
    }
  }
  assert.equal(EXPECTED.toggleWindow[0][1], "toggleMainWindow");
  assert.notEqual(EXPECTED.toggleWindow[0][1], "close");
});

test("a rebound key stops the old chord and runs the new one once", () => {
  const keybindings = { newTask: "Mod+Shift+Y" };
  const old = eventFor("Mod+N", "darwin");
  const oldRun = createEffects();
  assert.equal(dispatch(old, { keybindings, effects: oldRun.effects }), null);
  assert.deepEqual(oldRun.calls, []);
  assert.equal(old.prevented, 0);

  const rebound = eventFor("Mod+Shift+Y", "darwin");
  const newRun = createEffects();
  assert.equal(dispatch(rebound, { keybindings, effects: newRun.effects }), "newTask");
  assert.deepEqual(newRun.calls, [["runMenuCommand", "newTask"]]);
});

test("an explicitly unbound shortcut runs nothing", () => {
  const event = eventFor("Mod+N", "darwin");
  const { calls, effects } = createEffects();
  assert.equal(dispatch(event, { keybindings: { newTask: null }, effects }), null);
  assert.deepEqual(calls, []);
});

test("navigation does not repeat, other actions still do", () => {
  const repeatedBack = eventFor("Mod+BracketLeft", "darwin", { repeat: true });
  const backRun = createEffects();
  assert.equal(
    dispatch(repeatedBack, { effects: backRun.effects }),
    "navigateBack",
  );
  assert.deepEqual(backRun.calls, []);
  assert.equal(repeatedBack.prevented, 0);

  const repeatedTask = eventFor("Mod+N", "darwin", { repeat: true });
  const taskRun = createEffects();
  dispatch(repeatedTask, { effects: taskRun.effects });
  assert.deepEqual(taskRun.calls, [["runMenuCommand", "newTask"]]);
});

test("voice consumes the key only when its context takes it, and never repeats", () => {
  const toggle = eventFor("Mod+Shift+V", "darwin");
  const consumed = createEffects({ voiceConsumes: true });
  dispatch(toggle, { effects: consumed.effects });
  assert.deepEqual(consumed.calls, [["runVoice", "voiceToggle"]]);
  assert.equal(toggle.prevented, 1);

  const declined = eventFor("Mod+Shift+V", "darwin");
  const notConsumed = createEffects({ voiceConsumes: false });
  dispatch(declined, { effects: notConsumed.effects });
  assert.deepEqual(notConsumed.calls, [["runVoice", "voiceToggle"]]);
  assert.equal(declined.prevented, 0);

  const repeated = eventFor("Mod+Shift+V", "darwin", { repeat: true });
  const repeatRun = createEffects();
  dispatch(repeated, { effects: repeatRun.effects });
  assert.deepEqual(repeatRun.calls, []);
});

test("a plugin shortcut runs once, and an app shortcut still wins", () => {
  const pluginShortcuts = [
    { command: "voice.pushToTalk", binding: "Alt+Shift+Space" },
  ];
  const event = eventFor("Alt+Shift+Space", "darwin");
  const { calls, effects } = createEffects();
  assert.equal(dispatch(event, { pluginShortcuts, effects }), "plugin");
  assert.deepEqual(calls, [["executePluginCommand", "voice.pushToTalk"]]);
  assert.equal(event.prevented, 1);

  // Same chord as an app default: the app action runs, the plugin does not.
  const appEvent = eventFor("Mod+N", "darwin");
  const appRun = createEffects();
  dispatch(appEvent, {
    pluginShortcuts: [{ command: "voice.pushToTalk", binding: "Mod+N" }],
    effects: appRun.effects,
  });
  assert.deepEqual(appRun.calls, [["runMenuCommand", "newTask"]]);
});

test("modifier-only, composing, and IME events are ignored", () => {
  for (const event of [
    { key: "Meta", code: "MetaLeft", metaKey: true },
    { key: "Shift", code: "ShiftLeft", shiftKey: true },
    { key: "n", code: "KeyN", metaKey: true, isComposing: true },
    { key: "n", code: "KeyN", metaKey: true, keyCode: 229 },
  ]) {
    const prepared = { ...event, prevented: 0, preventDefault() { this.prevented += 1; } };
    const { calls, effects } = createEffects();
    assert.equal(dispatch(prepared, { effects }), null);
    assert.deepEqual(calls, []);
    assert.equal(prepared.prevented, 0);
  }
});
