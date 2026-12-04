import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

const LIFECYCLE_MODULE = "../electron/main/bootstrap/app-lifecycle.ts";
const STARTUP_MODULE = "../electron/main/bootstrap/startup.ts";
const POLICY_MODULE = "../electron/main/bootstrap/e2e-window-visibility.ts";
const STARTUP_MACOS_BADGE_CALL =
  'if (process.platform === "darwin") startTaskbarUnreadBadge();';
const PROBE_ENV = [
  "PI_DESKTOP_BOOT_PROBE",
  "PI_DESKTOP_SUPERVISION_PROBE",
  "PI_DESKTOP_MCP_CONTROL",
];

/**
 * Drives the real lifecycle and startup modules against a fake Electron
 * boundary. The point is the platform branch, not the tray widget: macOS must
 * never construct a Tray, while its Dock badge still starts from the real
 * `registerApplicationStartup` ready callback, and Windows/Linux keep the tray
 * plus exactly one badge startup.
 */
function createHarness() {
  const trayEvents = [];
  const trayMenus = [];
  const badgeCalls = [];
  const resizeCalls = [];
  const templateImageCalls = [];
  let trayInstances = 0;
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });

  class FakeTray {
    constructor(icon) {
      trayInstances += 1;
      this.icon = icon;
    }
    setToolTip() {}
    on(event, handler) {
      trayEvents.push({ event, handler });
    }
    setContextMenu(menu) {
      trayMenus.push(menu);
    }
  }

  const electron = {
    app: {
      isPackaged: false,
      getAppPath: () => "/pi-desktop",
      getLocale: () => "en",
      on() {},
      once() {},
      quit() {},
      dock: { setIcon() {} },
      setBadgeCount() {},
      setPath() {},
      getPath: () => "/tmp/pi-desktop-test/crash-dumps",
      setAboutPanelOptions() {},
      whenReady: () => ready,
    },
    BrowserWindow: { getAllWindows: () => [] },
    Menu: { buildFromTemplate: (template) => template },
    Tray: FakeTray,
    nativeImage: {
      createFromPath: () => ({
        isEmpty: () => false,
        resize(options) {
          resizeCalls.push(options);
          return {
            setTemplateImage(value) {
              templateImageCalls.push(value);
            },
          };
        },
      }),
    },
    nativeTheme: {},
    powerSaveBlocker: {},
    crashReporter: { start() {} },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value) => Buffer.from(value),
      decryptString: (value) => value.toString(),
    },
  };

  const shared = {
    APP_MENU_COMMANDS: [],
    APP_NAME: "PI-Desktop",
    APP_VERSION: "0.0.0",
    ErrorCodes: { HOST_UNAVAILABLE: "HOST_UNAVAILABLE" },
    IPC: {
      event: {
        traySessionActivated: "tray:activated",
        hostStatus: "host:status",
        agentQueueChanged: "agent:queue-changed",
        sessionsChanged: "sessions:changed",
      },
      invoke: { scheduledExecute: "scheduled:execute" },
    },
    isThemeColorScheme: () => false,
    migrateKeybindingOverrides: (value) => value,
    traySessionTitle: (title) => title,
  };
  const trayCatalog = {
    open: "Open",
    quit: "Quit",
    running: "Running",
    unread: "Unread",
    pinned: "Pinned",
    viewMore: "View more",
  };
  const i18n = {
    catalogs: new Proxy(
      {},
      {
        get: () => ({
          tray: trayCatalog,
          chat: { untitledTask: "Untitled" },
        }),
      },
    ),
    resolveAppLanguage: () => "en",
    resolveLocale: () => "en",
  };

  const modules = {
    electron,
    "@pi-desktop/shared": shared,
    "@pi-desktop/i18n": i18n,
    "../application-menu": { installApplicationMenu() {} },
    "../window-fullscreen": {
      isWindowFullScreen: () => false,
      setWindowFullScreen() {},
    },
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
        refresh: async () => badgeCalls.push("refresh"),
        replay: () => badgeCalls.push("replay"),
        observeEvent() {},
        observeInvoke() {},
      }),
    },
    "./window": { createWindow: async () => {} },
    "./window-visibility": { windowToggleAction: () => "hide" },
    "../plugin-display-locale": { syncPluginDisplayLocale: async () => {} },
    "../keep-awake": {
      createPowerSaveBlockerController: () => ({
        setEnabled() {},
        dispose() {},
      }),
    },
    "../runtime/scheduled-runner": {
      createScheduledRunner: () => ({ start() {}, stop() {} }),
    },
    "../plugin-asset-protocol": { installPluginAssetProtocol() {} },
    "../plugin-renderer-protocol": { installPluginRendererProtocol() {} },
    "../plugin-schemes": { registerPluginSchemes() {} },
    "../network-proxy": { applyNetworkProxyFromAppSettings: async () => {} },
    "../window-preferences": { readCloseBehavior: () => null },
    "../agent-host-bridge": {
      createAgentHostBridge: () => ({ agentHost: { start: async () => {} } }),
    },
    "../remote/backend-router": { createBackendRouter: () => ({}) },
    "./remote-hosts": {
      createRemoteHostsBoot: () => ({ open: async () => 0 }),
      setActiveRemoteHostsBoot() {},
    },
    "../mcp-control": {
      createMcpControlController: () => ({}),
      McpControlServer: class {},
      mcpControlRendererEvent: () => null,
    },
    "../session-list-probe": { runSessionListProbe: async () => ({}) },
    "../crash-report": {
      ensureCrashDumpsDirectory: () => "/tmp/pi-desktop-test/crash-dumps",
      reportPreviousCrashDumps() {},
    },
  };

  const builtinModules = {
    "node:fs": { existsSync: () => true },
    "node:path": { join },
  };

  function load(relative, sourceOverride) {
    const file = new URL(relative, import.meta.url);
    const source = sourceOverride ?? readFileSync(file, "utf8");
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
        if (id in builtinModules) return builtinModules[id];
        if (!(id in modules)) throw new Error(`unexpected dependency: ${id}`);
        return modules[id];
      },
      module.exports,
      module,
    );
    return module.exports;
  }

  // The lifecycle reveals windows through the real shared policy module.
  modules["./e2e-window-visibility"] = load(POLICY_MODULE);

  function createLifecycle() {
    const state = {
      tray: null,
      mainWindow: null,
      quitting: false,
      menuRendererReadyGate: null,
      applicationBooted: false,
      closeBehavior: "ask",
      agentHostBridge: null,
      backendRouter: null,
      desktopControl: null,
      mcpControl: null,
    };
    const lifecycle = load(LIFECYCLE_MODULE).createApplicationLifecycle({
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
    return { lifecycle, state };
  }

  /**
   * Registers the real startup sequence. `startupSource` lets one test run the
   * same harness against a controlled fixture of the module (used to prove the
   * macOS assertion actually depends on the startup badge call).
   */
  function start(lifecycle, state, { startupSource } = {}) {
    const startup = load(STARTUP_MODULE, startupSource);
    startup.registerApplicationStartup({
      hasSingleInstanceLock: true,
      state,
      dataDir: "/tmp/pi-desktop-test",
      logger: { app() {} },
      updater: {
        reclaimRelocatedUpdateCache: async () => {},
        startAutoCheck() {},
      },
      modelsDevCatalog: { ensureLoaded: async () => {} },
      plugins: {
        resolveThemeAsset: () => null,
        resolveRendererSource: () => null,
        setServices() {},
      },
      isSessionBusy: () => false,
      getHost: () => null,
      getMainWindow: () => null,
      sendToRenderer() {},
      applyDevelopmentBranding() {},
      createTray: () => lifecycle.createTray(),
      startTaskbarUnreadBadge: () => lifecycle.startTaskbarUnreadBadge(),
      dispatchApplicationMenuCommand() {},
      dispatchNativeMenuAction() {},
      prewarmPluginLauncher() {},
      registerIpc: () => async () => ({}),
      bootBackends: async () => {},
      applyApplicationMenuSettings() {},
      applyDeveloperMode() {},
      applyPreventScreenSleep() {},
      applyKeepAwakeWhileRunning() {},
      applyPluginLauncherShortcut() {},
      applyToggleWindowShortcut() {},
      ensureWindow: async () => true,
      bootHostStatus: () => ({}),
      flushPendingApplicationMenuCommands() {},
    });
  }

  /**
   * Applies the platform (and clears the boot-probe environment switches) for
   * the duration of a test. The returned cleanup restores both.
   */
  function activate(platform) {
    const previousPlatform = process.platform;
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: platform,
    });
    const previousEnv = PROBE_ENV.map((key) => [key, process.env[key]]);
    for (const key of PROBE_ENV) delete process.env[key];
    return () => {
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: previousPlatform,
      });
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
  }

  /** Let the ready callback run through its awaited boot stages. */
  async function settle() {
    resolveReady();
    for (let index = 0; index < 5; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return {
    createLifecycle,
    start,
    activate,
    settle,
    trayInstances: () => trayInstances,
    trayEvents,
    trayMenus,
    badgeCalls,
    resizeCalls,
    templateImageCalls,
  };
}

test("macOS creates no Tray, and tray creation alone starts no badge", () => {
  const h = createHarness();
  const { lifecycle, state } = h.createLifecycle();
  const restore = h.activate("darwin");
  try {
    lifecycle.createTray();
    // A later close-behavior or window path must not recreate one either.
    lifecycle.createTray();
    assert.equal(h.trayInstances(), 0);
    assert.equal(state.tray, null);
    assert.equal(h.templateImageCalls.length, 0);
    assert.deepEqual(h.badgeCalls, []);
  } finally {
    restore();
  }
});

test("macOS startup starts the Dock unread badge after ready without a Tray", async () => {
  const h = createHarness();
  const { lifecycle, state } = h.createLifecycle();
  h.start(lifecycle, state);
  const restore = h.activate("darwin");
  try {
    await h.settle();
    assert.equal(h.trayInstances(), 0);
    assert.equal(state.tray, null);
    assert.deepEqual(h.badgeCalls, ["refresh", "replay"]);
  } finally {
    restore();
  }
});

test("Windows/Linux keep the tray, its navigation handlers, and start the badge once", async () => {
  for (const platform of ["win32", "linux"]) {
    const h = createHarness();
    const { lifecycle, state } = h.createLifecycle();
    h.start(lifecycle, state);
    const restore = h.activate(platform);
    try {
      await h.settle();
      assert.equal(h.trayInstances(), 1, `${platform} keeps one tray`);
      assert.ok(state.tray, `${platform} stores the tray`);
      assert.deepEqual(
        h.trayEvents.map((event) => event.event),
        ["click", "mouse-enter", "right-click", "double-click"],
      );
      assert.equal(h.trayMenus.length, 1);
      assert.equal(h.resizeCalls.at(-1).width, 16);
      // Exactly one startup: the Tray owns it on non-macOS, the startup
      // darwin branch must not run a second refresh/replay.
      assert.deepEqual(h.badgeCalls, ["refresh", "replay"]);

      // Idempotent: a second activation reuses the same icon.
      lifecycle.createTray();
      assert.equal(h.trayInstances(), 1);
    } finally {
      restore();
    }
  }
});

test("the macOS startup assertion detects a dropped badge call (baseline)", async () => {
  const source = readFileSync(new URL(STARTUP_MODULE, import.meta.url), "utf8");
  assert.ok(
    source.includes(STARTUP_MACOS_BADGE_CALL),
    "startup macOS badge call not found; update this baseline fixture",
  );
  const fixture = source.replace(
    STARTUP_MACOS_BADGE_CALL,
    'if (process.platform === "darwin") { /* badge call removed */ }',
  );

  const h = createHarness();
  const { lifecycle, state } = h.createLifecycle();
  h.start(lifecycle, state, { startupSource: fixture });
  const restore = h.activate("darwin");
  try {
    await h.settle();
    // Same observable assertions as the real-source test above, so removing
    // the call from startup makes that test fail exactly this way.
    assert.equal(h.trayInstances(), 0);
    assert.deepEqual(h.badgeCalls, []);
  } finally {
    restore();
  }
});
