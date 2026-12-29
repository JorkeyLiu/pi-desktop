import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { e2eEnv, e2eWindowVisible } from "../../../scripts/e2e/visibility.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Every Electron launcher that starts the real app. Each must build its child
 * environment with `e2eEnv()`, which marks the run automated and strips an
 * inherited `PI_E2E_SHOW`, so the app stays hidden unless the launcher asks.
 */
const PRODUCTION_LAUNCHERS = [
  "scripts/e2e-electron-boot.mjs",
  "scripts/e2e-supervision.mjs",
  "scripts/e2e-scheduled.mjs",
  "scripts/e2e-automatic-session-title.mjs",
  "scripts/e2e-image-chat.mjs",
  "scripts/e2e-keep-awake.mjs",
  "scripts/e2e-long-conversation.mjs",
  "scripts/e2e-plugin-ui-slots.mjs",
  "scripts/e2e-provider-recovery.mjs",
  "scripts/e2e-sidebar-relaunch.mjs",
  "scripts/e2e-three-column-layout.mjs",
  "scripts/e2e-trusted-extensions.mjs",
  "scripts/e2e-window-controls.mjs",
  "scripts/e2e-scoped-history-real-host.mjs",
  "scripts/e2e-session-actions-latency.mjs",
  "scripts/e2e/live-voice-desktop.mjs",
  "scripts/e2e/taskflow-harness.mjs",
];

/**
 * Launchers allowed to open a real window. The reason names the native
 * assertion that needs it; a launcher without a reason here must stay hidden.
 */
const VISIBLE_LAUNCHER_EXCEPTIONS = {
  "scripts/e2e-window-controls.mjs":
    "asserts native focus, fullscreen, maximize, minimize and close-to-tray",
};

/**
 * Fixture windows allowed to be shown. Fixtures that only render, capture or
 * dispatch synthetic input stay hidden; these need the OS window itself.
 */
const VISIBLE_FIXTURE_EXCEPTIONS = {
  "scripts/e2e-close-role.mjs":
    "Menu.sendActionToFirstResponder(\"performClose:\") needs the macOS key window, which only a shown window becomes",
  "scripts/e2e-work-panel-drag.mjs":
    "Windows native hit-testing of work-panel edges needs a real window",
  "scripts/e2e/fixtures/window-surface/main.mjs":
    "Windows 11 native corner/surface pixel probe reads the composited window",
  "scripts/e2e/browser-preview-focus.ts":
    "asserts native focus transfer between shell and browser guest",
  "scripts/e2e/browser-capture-resize.ts":
    "captures the guest while native window bounds change",
  "apps/desktop/test/fixtures/overlay-selection-runner.cjs":
    "waits for document.hasFocus() and exercises native Copy",
  "apps/desktop/test/fixtures/live-voice-interaction-runner.cjs":
    "live voice interaction drives focus and media playback",
};

const SHOW_USAGE = /show:\s*true|showInactive\(|\.show\(\)/;

function walk(directory, extension) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return walk(relative, extension);
      return entry.name.endsWith(extension) ? [relative] : [];
    },
  );
}

test("e2eEnv is hidden by default and strips an inherited PI_E2E_SHOW", () => {
  const inherited = { PI_E2E_SHOW: "1", HOME: "/home/pi" };
  const hidden = e2eEnv(inherited);
  assert.equal(hidden.PI_E2E, "1");
  assert.equal(hidden.PI_E2E_SHOW, undefined);
  assert.equal(hidden.HOME, "/home/pi");
  assert.equal(e2eWindowVisible(hidden), false);

  const visible = e2eEnv(inherited, { visible: { reason: "native focus" } });
  assert.equal(visible.PI_E2E_SHOW, "1");
  assert.equal(e2eWindowVisible(visible), true);

  assert.throws(() => e2eEnv(inherited, { visible: { reason: "  " } }));
  assert.throws(() => e2eEnv(inherited, { visible: {} }));

  // A process that never opted in is not visible, whatever the shell exports.
  assert.equal(e2eWindowVisible({ PI_E2E_SHOW: "1" }), false);
});

test("every production app launcher opts into the shared hidden policy", () => {
  for (const launcher of PRODUCTION_LAUNCHERS) {
    const source = readFileSync(join(root, launcher), "utf8");
    assert.match(source, /e2eEnv\(/, `${launcher} must build its env with e2eEnv()`);
    if (!VISIBLE_LAUNCHER_EXCEPTIONS[launcher]) {
      assert.doesNotMatch(
        source,
        /visible:\s*\{/,
        `${launcher} must stay hidden unless it is a named native-window exception`,
      );
    }
  }
});

test("the launcher inventory covers every script that starts the app directory", () => {
  const appLaunch = /cwd:\s*(?:appDir|tree\.appDir|join\(root,\s*"apps",\s*"desktop"\))/;
  const found = walk("scripts", ".mjs")
    .filter((file) => appLaunch.test(readFileSync(join(root, file), "utf8")))
    .sort();
  assert.deepEqual(
    found,
    [...PRODUCTION_LAUNCHERS].sort(),
    "a new app launcher must be added to PRODUCTION_LAUNCHERS and use e2eEnv()",
  );
});

test("only named native-window fixtures show a window", () => {
  const files = [
    ...walk("scripts", ".mjs"),
    ...walk("scripts", ".ts"),
    ...walk("apps/desktop/test", ".mjs"),
    ...walk("apps/desktop/test", ".cjs"),
  ];
  // Only a file that creates a window can show one; the show-usage pattern is
  // then a real visibility decision rather than an assertion about source text.
  const shown = files
    .filter((file) => {
      const source = readFileSync(join(root, file), "utf8");
      return source.includes("new BrowserWindow") && SHOW_USAGE.test(source);
    })
    .sort();
  for (const file of shown) {
    assert.ok(
      VISIBLE_FIXTURE_EXCEPTIONS[file],
      `${file} shows a window; convert it to hidden or name the native assertion it needs`,
    );
  }
  for (const file of Object.keys(VISIBLE_FIXTURE_EXCEPTIONS)) {
    assert.ok(shown.includes(file), `${file} no longer shows a window; drop its exception`);
  }
});

test("e2e-context-lifecycle fails closed on the removed --visible opt-in", () => {
  const entryPath = "scripts/e2e-context-lifecycle.mjs";
  const entry = readFileSync(join(root, entryPath), "utf8");
  const rejection = entry.indexOf('"--visible"');
  const dispatch = entry.indexOf("runners[modeArg](");
  assert.ok(
    rejection !== -1 && dispatch !== -1 && rejection < dispatch,
    `${entryPath} must reject --visible before dispatching any runner (no silent ignore, no launch)`,
  );
  assert.match(entry, /--visible is no longer supported/);
  assert.doesNotMatch(entry, /visible:\s*\{/, `${entryPath} must not pass a visible opt-in to any runner`);

  const resumedChain = readFileSync(
    join(root, "scripts/e2e/context-lifecycle/delegate-resumed-chain.mjs"),
    "utf8",
  );
  assert.doesNotMatch(resumedChain, /--visible|visible:\s*\{|RESUMED_CHAIN_VISIBLE/);

  // CLI behavior: both the flag-alone and historical `<mode> --visible`
  // forms exit non-zero with the removed-opt-in message and never emit a
  // PASS result (i.e. nothing launched).
  for (const args of [["--visible"], ["delegate-running", "--visible"]]) {
    const result = spawnSync(process.execPath, [join(root, entryPath), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    assert.notEqual(
      result.status,
      0,
      `node ${entryPath} ${args.join(" ")} must exit non-zero, output: ${output.slice(0, 500)}`,
    );
    assert.match(output, /--visible is no longer supported/);
    assert.doesNotMatch(output, /"status":"PASS"/);
  }
});

test("platform-scoped fixture exceptions check the platform before showing", () => {
  for (const [file, reason] of Object.entries(VISIBLE_FIXTURE_EXCEPTIONS)) {
    if (!/Windows/.test(reason)) continue;
    const source = readFileSync(join(root, file), "utf8");
    const platformCheck = source.search(/process\.platform/);
    const show = source.search(SHOW_USAGE);
    assert.ok(
      platformCheck !== -1 && platformCheck < show,
      `${file} must gate its native window to the platform its exception names`,
    );
  }
});
