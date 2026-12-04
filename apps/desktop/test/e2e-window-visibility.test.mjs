import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const POLICY_MODULE = "../electron/main/bootstrap/e2e-window-visibility.ts";
const LIFECYCLE_MODULE = "../electron/main/bootstrap/app-lifecycle.ts";
const ACTIVATION_MODULE = "../electron/main/bootstrap/app-activation.ts";

/**
 * Loads a main-process TypeScript module through a CommonJS shim so the real
 * source runs against fake Electron boundaries. The harness is the test: it
 * drives the actual restore/startup decision, not a re-implementation of it.
 */
function loadModule(relative, modules, builtins = {}) {
  const file = new URL(relative, import.meta.url);
  const source = readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      if (id in builtins) return builtins[id];
      if (!(id in modules)) throw new Error(`unexpected dependency: ${id}`);
      return modules[id];
    },
    module.exports,
    module,
  );
  return module.exports;
}

/** Runs `body` with exactly the given E2E variables, restoring them after. */
async function withEnv(vars, body) {
  const saved = {};
  for (const key of ["PI_E2E", "PI_E2E_SHOW"]) saved[key] = process.env[key];
  for (const key of ["PI_E2E", "PI_E2E_SHOW"]) delete process.env[key];
  Object.assign(process.env, vars);
  try {
    return await body();
  } finally {
    for (const key of ["PI_E2E", "PI_E2E_SHOW"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function createRevealTarget({ minimized = false } = {}) {
  const calls = [];
  return {
    calls,
    isMinimized: () => minimized,
    restore: () => calls.push("restore"),
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
  };
}

function createLifecycleHarness() {
  const calls = [];
  const mainWindow = {
    isDestroyed: () => false,
    isVisible: () => false,
    isFocused: () => false,
    isMinimized: () => false,
    restore: () => calls.push("restore"),
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
    hide: () => calls.push("hide"),
  };
  const state = {
    tray: null,
    mainWindow,
    quitting: false,
    menuRendererReadyGate: null,
    applicationBooted: true,
    closeBehavior: "ask",
    agentHostBridge: null,
    backendRouter: null,
    desktopControl: null,
    mcpControl: null,
  };
  const modules = {
    electron: {
      app: {
        isPackaged: false,
        getAppPath: () => "/pi-desktop",
        getLocale: () => "en",
        on() {},
        once() {},
        quit() {},
        whenReady: () => new Promise(() => {}),
      },
      BrowserWindow: { getAllWindows: () => [] },
      Menu: { buildFromTemplate: (template) => template },
      Tray: class {},
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      nativeTheme: {},
      powerSaveBlocker: {},
    },
    "@pi-desktop/shared": {
      APP_MENU_COMMANDS: [],
      APP_NAME: "PI-Desktop",
      IPC: { event: { traySessionActivated: "tray:activated", menuCommand: "menu:command" } },
      isThemeColorScheme: () => false,
      traySessionTitle: (title) => title,
      migrateKeybindingOverrides: (value) => value,
    },
    "@pi-desktop/i18n": {
      catalogs: new Proxy({}, { get: () => ({ tray: {} }) }),
      resolveAppLanguage: () => "en",
      resolveLocale: () => "en",
    },
    "../application-menu": { installApplicationMenu() {} },
    "../window-fullscreen": { isWindowFullScreen: () => false, setWindowFullScreen() {} },
    "../tray-sessions": {
      createTraySessions: () => ({
        refresh: async () => {},
        observeEvent() {},
        getGroups: () => [],
        canActivate: () => true,
      }),
    },
    "../taskbar-unread-badge": {
      createTaskbarUnreadBadge: () => ({
        refresh: async () => {},
        replay() {},
        observeEvent() {},
        observeInvoke() {},
      }),
    },
    "./window": { createWindow: async () => {} },
    "./window-visibility": { windowToggleAction: () => "show" },
    "../plugin-display-locale": { syncPluginDisplayLocale: async () => {} },
    "../keep-awake": {
      createPowerSaveBlockerController: () => ({ setEnabled() {}, dispose() {} }),
    },
  };
  modules["./e2e-window-visibility"] = loadModule(POLICY_MODULE, {});
  const lifecycle = loadModule(LIFECYCLE_MODULE, modules, {
    "node:fs": { existsSync: () => true },
    "node:path": { join: (...parts) => parts.join("/") },
  }).createApplicationLifecycle({
    state,
    appState: {},
    appearanceState: { updaterLocale: "en" },
    dataDir: "/tmp/pi-desktop-test",
    isDevelopmentBuild: false,
    windowsAllowedToClose: new WeakSet(),
    windowMinWidth: 800,
    windowMinHeight: 600,
    windowBoundsSettleMs: 0,
    workPanelNativeResizeSettleMs: 0,
    applyWorkPanelReservation() {},
    markWorkPanelChatResizeActive() {},
    workPanelMinimumWindowWidth: () => 800,
    observedWorkPanelBaseBounds: () => ({}),
    classifyDisplayTransition: () => "same-display",
    sendToRenderer() {},
    safeOpenExternal: async () => {},
    showPluginLauncher: async () => {},
    askCloseBehavior: async () => null,
    applyCloseBehavior() {},
    browserHost: {},
    pluginViews: {},
    plugins: {},
    logger: { app() {} },
    refreshReleaseNotes() {},
    applyPluginLauncherShortcut() {},
    applyToggleWindowShortcut() {},
    broadcastPluginPanelEvent() {},
    getHost: () => null,
    getRunningSessionIds: () => [],
  });
  return { lifecycle, calls };
}

test("normal app reveals the main window: restore when minimized, then show and focus", () => {
  const { revealMainWindow } = loadModule(POLICY_MODULE, {});
  assert.equal(revealMainWindow(createRevealTarget({ minimized: true }), {}), true);
  const target = createRevealTarget();
  assert.equal(revealMainWindow(target, {}), true);
  assert.deepEqual(target.calls, ["show", "focus"]);
  const minimized = createRevealTarget({ minimized: true });
  revealMainWindow(minimized, {});
  assert.deepEqual(minimized.calls, ["restore", "show", "focus"]);
});

test("hidden E2E run never touches native visibility", () => {
  const { revealMainWindow, hidesWindowsForE2E, shouldRevealMainWindow } = loadModule(POLICY_MODULE, {});
  const env = { PI_E2E: "1" };
  assert.equal(hidesWindowsForE2E(env), true);
  assert.equal(shouldRevealMainWindow(env), false);
  const target = createRevealTarget({ minimized: true });
  assert.equal(revealMainWindow(target, env), false);
  assert.deepEqual(target.calls, []);
  // Only the exact documented opt-in value reveals; anything else stays hidden.
  for (const PI_E2E_SHOW of ["0", "", "yes", "true"]) {
    assert.equal(revealMainWindow(createRevealTarget(), { PI_E2E: "1", PI_E2E_SHOW }), false);
  }
});

test("a deliberate visible E2E exception reveals the main window", () => {
  const { revealMainWindow } = loadModule(POLICY_MODULE, {});
  const target = createRevealTarget();
  assert.equal(revealMainWindow(target, { PI_E2E: "1", PI_E2E_SHOW: "1" }), true);
  assert.deepEqual(target.calls, ["show", "focus"]);
});

test("restoreMainWindow follows the policy for a real lifecycle", async () => {
  const { lifecycle, calls } = createLifecycleHarness();

  await withEnv({ PI_E2E: "1" }, async () => {
    lifecycle.restoreMainWindow();
    await settle();
    await settle();
  });
  assert.deepEqual(calls, [], "hidden E2E must not show or focus the window");

  await withEnv({}, async () => {
    lifecycle.restoreMainWindow();
    await settle();
    await settle();
  });
  assert.deepEqual(calls, ["show", "focus"], "normal app restores its window");

  calls.length = 0;
  await withEnv({ PI_E2E: "1", PI_E2E_SHOW: "1" }, async () => {
    lifecycle.restoreMainWindow();
    await settle();
    await settle();
  });
  assert.deepEqual(calls, ["show", "focus"], "documented exception still restores");
});

test("activation, second-instance and did-become-active restore through the same policy", () => {
  const app = new EventEmitter();
  const { registerApplicationActivation } = loadModule(ACTIVATION_MODULE, { electron: { app } });
  let restored = 0;
  let visible = false;
  let booted = true;
  registerApplicationActivation({
    restoreMainWindow: () => {
      restored += 1;
    },
    isQuitting: () => false,
    isApplicationBooted: () => booted,
    hasVisibleWindow: () => visible,
  });
  app.emit("activate");
  assert.equal(restored, 1);
  app.emit("second-instance");
  assert.equal(restored, 2);
  visible = true;
  if (process.platform === "darwin") {
    // A visible window is already what the user is looking at.
    app.emit("did-become-active");
    assert.equal(restored, 2);
    visible = false;
    app.emit("did-become-active");
    assert.equal(restored, 3);
    booted = false;
    app.emit("did-become-active");
    assert.equal(restored, 3);
  }
});
