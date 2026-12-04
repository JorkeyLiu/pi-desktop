import {
  readSettingsSource,
  readMainSource,
  readAppSource,
  readSharedTypesSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(
  pathToFileURL(new URL("./helpers/ts-import-hooks.mjs", import.meta.url).pathname),
);
const { findKeybindingConflict } = await import("../src/lib/keybinding-conflict.ts");
const { KEYBOARD_SHORTCUTS } = await import(
  "../../../packages/shared/src/keyboard-shortcuts.ts"
);

const shortcutSource = await readFile(
  new URL("../../../packages/shared/src/keyboard-shortcuts.ts", import.meta.url),
  "utf8",
);
const sharedTypesSource = await readSharedTypesSource();
const dispatchSource = await readFile(
  new URL("../src/features/app/shortcut-dispatch.ts", import.meta.url),
  "utf8",
);
const appSource = await readAppSource();
const menuSource = await readFile(
  new URL("../electron/main/application-menu.ts", import.meta.url),
  "utf8",
);
const mainSource = await readMainSource();
const settingsSource = await readSettingsSource();
const sectionSource = await readFile(
  new URL("../src/components/settings/KeyboardShortcutsSection.tsx", import.meta.url),
  "utf8",
);
const searchSource = await readFile(
  new URL("../src/lib/settings-search.ts", import.meta.url),
  "utf8",
);
const stylesSource = await loadStyles();

test("shared shortcut map drives renderer dispatch and native menu accelerators", () => {
  for (const id of [
    "navigateBack",
    "navigateForward",
    "newTask",
    "openProject",
    "openSettings",
    "openSearch",
    "openCommandPalette",
    "toggleSidebar",
    "openWorkPanel",
    "openPluginLauncher",
    "abort",
    "toggleWindow",
    "resetZoom",
    "zoomIn",
    "zoomOut",
    "toggleFullScreen",
    "voiceToggle",
    "voiceCancel",
  ]) {
    assert.match(shortcutSource, new RegExp(`"${id}"`));
  }
  assert.match(appSource, /KEYBOARD_SHORTCUTS\.find/);
  assert.match(appSource, /settings\?\.keybindings/);
  assert.match(dispatchSource, /keybindingMatchesEvent/);
  assert.match(appSource, /keybindingDisplayParts/);
  assert.match(appSource, /dispatchShortcut\(/);
  assert.match(appSource, /runVoice: \(id\) => runLiveVoiceShortcut\(id\)/);
  assert.match(appSource, /openWorkPanel: \{ kind: "toggleWorkPanel" \}/);
  assert.match(appSource, /useAppStore\.getState\(\)\.toggleWorkPanel\(\)/);
  assert.match(menuSource, /resolveKeybinding\(shortcut, keybindings/);
  assert.match(menuSource, /keybindingToElectronAccelerator/);
  assert.match(mainSource, /applyApplicationMenuSettings/);
  assert.match(mainSource, /keybindings\?:\s*unknown/);
  assert.match(mainSource, /applyPluginLauncherShortcut/);
  assert.match(mainSource, /globalShortcut\.register/);
  assert.match(mainSource, /keyboard\.setGlobalShortcut/);
  assert.match(mainSource, /pluginLauncherBinding: string \| null/);
  assert.match(
    mainSource,
    /launcherState\.pluginLauncherAccelerator && launcherState\.pluginLauncherAccelerator !== accelerator/,
  );
  assert.match(mainSource, /method === "keyboard\.shortcut"/);
});

test("global shortcut dispatch ignores incomplete keyboard events", () => {
  assert.match(appSource, /dispatchShortcut\(/);
  assert.match(dispatchSource, /MODIFIER_ONLY_KEYS\.has\(event\.key\)/);
  assert.match(dispatchSource, /event\.isComposing/);
  assert.match(dispatchSource, /event\.keyCode === 229/);
  assert.match(dispatchSource, /event\.repeat && intent\.kind === "navigate"/);
  assert.match(
    dispatchSource,
    /intent\.kind === "voice"[\s\S]*event\.repeat[\s\S]*runVoice\(intent\.id\)/,
  );
});

test("Basics exposes editable, conflict-safe, resettable shortcut mappings", () => {
  assert.match(sharedTypesSource, /keybindings\?: KeybindingOverrides/);
  assert.match(
    shortcutSource,
    /export type KeybindingOverrides = Partial<Record<KeyboardShortcutId, string \| null>>/,
  );
  assert.match(settingsSource, /<KeyboardShortcutsSection/);
  assert.match(sectionSource, /keybindingFromEvent/);
  assert.match(sectionSource, /isAllowedKeybinding/);
  assert.match(sectionSource, /isReservedKeybinding/);
  assert.match(sectionSource, /findKeybindingConflict/);
  assert.match(sectionSource, /settings\.shortcutConflict/);
  assert.match(sectionSource, /settings\.shortcutUnbound/);
  assert.match(sectionSource, /settings\.shortcutDisable/);
  assert.match(sectionSource, /hasOwnProperty\.call/);
  assert.match(sectionSource, /mode === "disabled"/);
  assert.match(sectionSource, /onKeyDown=\{\s*recording/);
  assert.match(sectionSource, /delete next\[shortcut\.id\]/);
  assert.match(sectionSource, /saveSettings\(\{ keybindings: \{\} \}\)/);
  assert.match(searchSource, /settings\.keyboard/);
  assert.match(stylesSource, /\.shortcut-recorder\.recording\s*\{/);
  assert.match(stylesSource, /\.shortcut-keybinding kbd\s*\{/);
});

test("recording a binding catches the same physical chord", () => {
  const newTask = KEYBOARD_SHORTCUTS.find((shortcut) => shortcut.id === "newTask");
  const openSearch = KEYBOARD_SHORTCUTS.find((shortcut) => shortcut.id === "openSearch");
  // `openSearch` is already saved as Mod+K. Recording Ctrl+K for newTask on
  // Windows/Linux is the same physical key, so without platform-aware
  // comparison the new binding would save and one of the two would silently
  // never dispatch.
  const saved = { openSearch: "Mod+K" };
  assert.equal(
    findKeybindingConflict(newTask, { ...saved, newTask: "Ctrl+K" }, saved, "win32")?.id,
    "openSearch",
  );
  assert.equal(
    findKeybindingConflict(newTask, { ...saved, newTask: "Ctrl+K" }, saved, "linux")?.id,
    "openSearch",
  );
  // macOS keeps Control and Command apart, so both stay reachable.
  assert.equal(
    findKeybindingConflict(newTask, { ...saved, newTask: "Ctrl+K" }, saved, "darwin"),
    undefined,
  );
  // A different chord is not a conflict.
  assert.equal(
    findKeybindingConflict(newTask, { ...saved, newTask: "Alt+Shift+U" }, saved, "win32"),
    undefined,
  );
});
