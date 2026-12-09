/**
 * Behavioral coverage for the production application menu template.
 *
 * The real `buildApplicationMenuTemplate` is imported (with a minimal Electron
 * `Menu` stub) so the macOS Close Window wiring is asserted on the actual menu
 * items rather than on source text: the close role is native with no explicit
 * accelerator, stays separate from the window toggle, and the platform's edit
 * and window roles are preserved.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
register(pathToFileURL(join(here, "helpers/electron-menu-stub-hook.mjs")));

const { buildApplicationMenuTemplate } = await import(
  "../electron/main/application-menu.ts"
);
const { catalogs, resolveLocale } = await import("@pi-desktop/i18n");

const labels = catalogs[resolveLocale("en")];

function build(platform, overrides = {}) {
  const dispatched = [];
  const native = [];
  const template = buildApplicationMenuTemplate({
    platform,
    locale: "en",
    dispatch: (command) => dispatched.push(command),
    dispatchNative: (action) => native.push(action),
    ...overrides,
  });
  return { template, dispatched, native };
}

function submenu(template, label) {
  const item = template.find((candidate) => candidate.label === label);
  assert.ok(item, `missing top-level menu: ${label}`);
  assert.ok(Array.isArray(item.submenu), `menu has no submenu: ${label}`);
  return item.submenu;
}

function flatten(items) {
  return items.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? flatten(item.submenu) : []),
  ]);
}

test("macOS File menu Close Window is a plain click-to-close item with no close role or accelerator", () => {
  const { template, native } = build("darwin");
  const file = submenu(template, labels.menu.file);
  const closeItems = file.filter((item) => item.role === "close");
  assert.equal(closeItems.length, 0, "the native close role must not own Cmd+W");

  const close = file.find((item) => item.label === labels.menu.closeMainWindow);
  assert.ok(close, "File menu must expose the Close Window item");
  // No accelerator: a menu accelerator would be consumed by the menu
  // system before the focused web contents could report the chord, so
  // Cmd+W is routed per surface instead (see close-shortcut).
  assert.equal(close.accelerator, undefined);
  assert.equal(close.role, undefined);
  assert.equal(close.id, undefined, "close must not revive a configurable command id");
  assert.equal(typeof close.click, "function");
  close.click();
  assert.deepEqual(native, ["close"], "menu click keeps the plain close-window fallback");

  // The window-visibility toggle stays a separate command item.
  const toggle = file.find((item) => item.label === labels.menu.toggleWindow);
  assert.ok(toggle, "File menu must keep the window toggle");
  assert.equal(toggle.role, undefined);
  assert.equal(typeof toggle.click, "function");
  toggle.click();
  assert.deepEqual(native, ["close", "toggleMainWindow"]);
  assert.ok(!closeItems.includes(toggle));

  // Other native roles remain untouched.
  const appMenu = submenu(template, "PI-Desktop");
  for (const role of ["about", "services", "hide", "hideOthers", "unhide", "quit"]) {
    assert.ok(
      appMenu.some((item) => item.role === role),
      `application menu lost role: ${role}`,
    );
  }
});

test("macOS keeps native edit and window roles alongside the close role", () => {
  const { template } = build("darwin");
  const edit = submenu(template, labels.menu.edit);
  for (const role of [
    "undo",
    "redo",
    "cut",
    "copy",
    "paste",
    "pasteAndMatchStyle",
    "delete",
    "selectAll",
  ]) {
    assert.ok(
      edit.some((item) => item.role === role),
      `edit menu lost role: ${role}`,
    );
  }
  const window = submenu(template, labels.menu.window);
  for (const role of ["minimize", "zoom", "front"]) {
    assert.ok(
      window.some((item) => item.role === role),
      `window menu lost role: ${role}`,
    );
  }
});

test("Windows and Linux keep their OS close entry and gain no close role", () => {
  for (const platform of ["win32", "linux"]) {
    const { template } = build(platform);
    assert.equal(
      flatten(template).filter((item) => item.role === "close").length,
      0,
      `${platform} must not add a macOS close role`,
    );
    const file = submenu(template, labels.menu.file);
    assert.ok(
      file.some((item) => item.label === labels.menu.settings),
      `${platform} keeps the File menu settings command`,
    );
    const toggle = file.find((item) => item.label === labels.menu.toggleWindow);
    assert.ok(toggle && typeof toggle.click === "function");
  }
});

test("menu commands dispatch the same shell action as shortcut intents", () => {
  const { template, dispatched } = build("darwin");
  const file = submenu(template, labels.menu.file);
  file.find((item) => item.label === labels.menu.newTask).click();
  assert.deepEqual(dispatched, ["newTask"]);
});
