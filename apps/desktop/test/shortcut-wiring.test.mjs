/**
 * Catalog-to-execution wiring.
 *
 * The catalog in `packages/shared/src/keyboard-shortcuts.ts` is the only list
 * of shortcut ids. `SHORTCUT_INTENTS` is a `Record<KeyboardShortcutId, ...>`,
 * so a new catalog id without an execution decision fails typecheck; this test
 * covers the runtime half: every id has an intent, a customized binding reaches
 * the same intent as the default, and the menu-command path is the same action.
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
  keybindingMatchesEvent,
  resolveKeybinding,
} = await import("../../../packages/shared/src/keyboard-shortcuts.ts");
const { APP_MENU_COMMANDS, NATIVE_MENU_ACTIONS } = await import(
  "../../../packages/shared/src/protocol.ts"
);
const { SHORTCUT_INTENTS } = await import(
  "../src/features/app/shortcut-intents.ts"
);

function matchedId(event, overrides, platform) {
  return KEYBOARD_SHORTCUTS.find((shortcut) =>
    keybindingMatchesEvent(
      resolveKeybinding(shortcut, overrides, platform),
      event,
      platform,
    ),
  )?.id;
}
test("every catalog id has exactly one execution intent", () => {
  assert.deepEqual(
    Object.keys(SHORTCUT_INTENTS).sort(),
    [...KEYBOARD_SHORTCUT_IDS].sort(),
  );
});

test("a customized binding reaches the same intent as the default", () => {
  const customized = matchedId(
    { key: "y", code: "KeyY", metaKey: true, shiftKey: true },
    { newTask: "Mod+Shift+Y" },
    "darwin",
  );
  assert.equal(customized, "newTask");
  assert.deepEqual(SHORTCUT_INTENTS[customized], {
    kind: "menuCommand",
    command: "newTask",
  });

  const byDefault = matchedId(
    { key: "n", code: "KeyN", metaKey: true },
    undefined,
    "darwin",
  );
  assert.equal(byDefault, "newTask");
  assert.deepEqual(SHORTCUT_INTENTS[byDefault], SHORTCUT_INTENTS[customized]);
});

test("the menu-command intent is the command the native menu sends", () => {
  for (const [id, intent] of Object.entries(SHORTCUT_INTENTS)) {
    if (intent.kind !== "menuCommand") continue;
    assert.ok(
      APP_MENU_COMMANDS.includes(intent.command),
      `${id} must route through an allowlisted menu command`,
    );
  }
  // The renderer and the macOS menu reach the same shell command for newTask.
  assert.equal(SHORTCUT_INTENTS.newTask.command, "newTask");
});

test("an unbound shortcut reaches no intent", () => {
  const id = matchedId(
    { key: "n", code: "KeyN", metaKey: true },
    { newTask: null },
    "darwin",
  );
  assert.notEqual(id, "newTask");
  assert.equal(
    keybindingMatchesEvent(
      resolveKeybinding(
        KEYBOARD_SHORTCUTS.find((shortcut) => shortcut.id === "newTask"),
        { newTask: null },
        "darwin",
      ),
      { key: "n", code: "KeyN", metaKey: true },
      "darwin",
    ),
    false,
  );
});

test("voice keeps its own context and native intents stay allowlisted", () => {
  assert.deepEqual(SHORTCUT_INTENTS.voiceToggle, {
    kind: "voice",
    id: "voiceToggle",
  });
  assert.deepEqual(SHORTCUT_INTENTS.voiceCancel, {
    kind: "voice",
    id: "voiceCancel",
  });
  for (const intent of Object.values(SHORTCUT_INTENTS)) {
    if (intent.kind !== "native") continue;
    assert.ok(NATIVE_MENU_ACTIONS.includes(intent.action));
  }
  // The window toggle is a hide/restore action, never a close.
  assert.deepEqual(SHORTCUT_INTENTS.toggleWindow, {
    kind: "native",
    action: "toggleMainWindow",
  });
  assert.equal(
    Object.values(SHORTCUT_INTENTS).some(
      (intent) => intent.kind === "native" && intent.action === "close",
    ),
    false,
  );
});
