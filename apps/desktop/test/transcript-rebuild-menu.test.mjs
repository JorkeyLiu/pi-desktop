/**
 * Anchored context rebuild from an assistant turn (per-message entry).
 *
 * Layers, modeled on transcript-delete-menu.test.mjs:
 *  1. Store payload: the real rebuild slice forwards
 *     `{sessionId, mode, anchorMessageId}` to the (recording) API boundary,
 *     and a tail rebuild sends no anchor key at all.
 *  2. Interaction: `MessageRebuildMenu` is driven through its real handlers
 *     on a small hooks harness — trigger click opens the shared anchored
 *     menu with both mode items (inspector labels and hints), selecting
 *     `task_flow` dispatches exactly once with the turn's anchor and closes
 *     the menu, with no confirmation step.
 *  3. Anchor derivation: the turn's last durable message id, scanned from
 *     the end of its parts (trailing activity does not move it); no message
 *     part means no anchor.
 *  4. Rendered runtime (Vite SSR, real modules): a completed history turn
 *     carries the "Rebuild context here" trigger when rebuild is available
 *     for its pane session, and none for a pi-native session; a checkpoint
 *     anchored at the turn renders after it.
 *  5. Locales: the trigger label and the reused mode labels/hints are
 *     present and non-empty in both shipped catalogs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const contextRebuild = await import("../src/lib/context-rebuild.ts");

// The locale sources are read straight from `packages/i18n/src` so the test
// works before the shared package build exists (same pattern as the delete
// menu suite).
function loadLocale(file, imports = {}) {
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unmocked locale import ${id} of ${file.pathname}`);
      return imports[id];
    },
    module.exports,
    module,
  );
  return module.exports;
}
const localeDir = (code) => new URL(`../../../packages/i18n/src/locales/${code}/index.ts`, import.meta.url);
const { en: englishCatalog } = loadLocale(localeDir("en"));
const { zhCN: chineseCatalog } = loadLocale(localeDir("zh-CN"), { "../en/index.js": { en: englishCatalog } });
const catalogs = { en: englishCatalog, "zh-CN": chineseCatalog };
const chat = catalogs.en.chat;
const t = (key, values) => {
  const raw = key
    .split(".")
    .reduce((node, part) => (node && typeof node === "object" ? node[part] : undefined), catalogs.en);
  if (typeof raw !== "string") return key;
  return values
    ? raw.replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name] ?? ""))
    : raw;
};

function load(file, imports) {
  const source = readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unmocked dependency ${id} of ${file.pathname}`);
      return imports[id];
    },
    module.exports,
    module,
  );
  return module.exports;
}

const { onMenuKeyDown } = load(
  new URL("../src/features/chat/transcript/menu-keyboard.ts", import.meta.url),
  { react: {} },
);

/* ------------------------------------------------------------------ */
/* 1. Store payload: the real rebuild slice forwards the anchor.       */
/* ------------------------------------------------------------------ */

test("the rebuild slice sends {sessionId, mode, anchorMessageId} for an anchored rebuild and no anchor for a tail rebuild", async () => {
  const apiCalls = [];
  const toasts = [];
  const state = {
    activeSessionId: "s1",
    sessions: [{ id: "s1" }],
    messages: [{ id: "a1" }],
    pendingContextRebuilds: {},
    sessionCompactions: {},
    showToast: (message, options) => toasts.push({ message, variant: options?.variant }),
  };
  const { createRebuildSlice } = load(
    new URL("../src/stores/slices/rebuild-slice.ts", import.meta.url),
    {
      i18next: { default: { t: (key) => key }, t: (key) => key },
      "@pi-desktop/shared": {},
      "../../lib/api": {
        api: {
          rebuildContext: async (req) => {
            apiCalls.push(req);
            return { accepted: true };
          },
          undoContextRebuild: async () => ({ accepted: true }),
        },
      },
      "../../lib/context-rebuild": contextRebuild,
      "../app-state": {},
      "./types": {},
    },
  );
  const slice = createRebuildSlice({
    get: () => state,
    set: (update) => {
      Object.assign(state, typeof update === "function" ? update(state) : update);
    },
    withoutRecordKey: (record, key) => {
      const next = { ...record };
      delete next[key];
      return next;
    },
  });

  await slice.rebuildContext("s1", "task_flow", "a-last");
  assert.deepEqual(apiCalls, [{ sessionId: "s1", mode: "task_flow", anchorMessageId: "a-last" }]);
  assert.deepEqual(state.pendingContextRebuilds.s1?.mode, "task_flow");
  state.pendingContextRebuilds = {};

  await slice.rebuildContext(undefined, "message_flow");
  assert.equal(apiCalls.length, 2);
  assert.deepEqual(apiCalls[1], { sessionId: "s1", mode: "message_flow" });
  assert.ok(!Object.hasOwn(apiCalls[1], "anchorMessageId"), "a tail rebuild sends no anchor key");
});

/* ------------------------------------------------------------------ */
/* 2. Interaction harness over MessageRebuildMenu.                     */
/* ------------------------------------------------------------------ */

const TriggerStub = function TooltipButton() {};
const AnchoredMenuStub = function AnchoredMenu(props) {
  const { open, trigger, children } = props ?? {};
  return {
    type: "__anchored-menu__",
    props: {
      ...props,
      open,
      trigger: typeof trigger === "function" ? trigger({ current: null }) : trigger,
      children: open ? children : undefined,
    },
  };
};
const NullStub = () => null;

function createHooksHarness() {
  const slots = [];
  let cursor = 0;
  const api = {
    Fragment: "__fragment",
    useState(init) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof init === "function" ? init() : init;
      return [
        slots[index],
        (next) => {
          slots[index] = typeof next === "function" ? next(slots[index]) : next;
        },
      ];
    },
    useRef(init) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: init };
      return slots[index];
    },
    useId() {
      const index = cursor++;
      if (!(index in slots)) slots[index] = `:r${index}:`;
      return slots[index];
    },
    useMemo(factory) {
      cursor++;
      return factory();
    },
    useCallback(fn) {
      cursor++;
      return fn;
    },
    useEffect() {
      cursor++;
    },
    useLayoutEffect() {
      cursor++;
    },
  };
  return { api, beginRender: () => { cursor = 0; } };
}

const childElements = (node, out = []) => {
  if (Array.isArray(node)) {
    for (const child of node) childElements(child, out);
  } else if (node && typeof node === "object" && "type" in node) {
    const expanded = node.type === AnchoredMenuStub ? AnchoredMenuStub(node.props) : node;
    out.push(expanded);
    childElements(expanded.props?.children, out);
    if (expanded.type === "__anchored-menu__") childElements(expanded.props?.trigger, out);
  }
  return out;
};
const textOf = (node) => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object") return textOf(node.props?.children);
  return "";
};

function mountRebuildMenu(tContext, props, calls) {
  const harness = createHooksHarness();
  globalThis.document = { activeElement: null };
  tContext.after(() => {
    delete globalThis.document;
  });
  const store = {
    rebuildContext: async (...args) => {
      calls.push(args);
    },
  };
  const { MessageRebuildMenu } = load(
    new URL("../src/features/chat/transcript/MessageRebuildMenu.tsx", import.meta.url),
    {
      react: harness.api,
      "react/jsx-runtime": {
        jsx: (type, props) => ({ type, props: props ?? {} }),
        jsxs: (type, props) => ({ type, props: props ?? {} }),
        Fragment: "__fragment",
      },
      "react-i18next": { useTranslation: () => ({ t }) },
      "../../../lib/context-rebuild": {},
      "../../../stores/app-store": { useAppStore: (selector) => selector(store) },
      "../../../components/icons": new Proxy({}, { get: () => NullStub }),
      "../../../components/ui": { TooltipButton: TriggerStub },
      "../../../components/settings/AnchoredMenu": { AnchoredMenu: AnchoredMenuStub },
      "./menu-keyboard": { onMenuKeyDown },
    },
  );
  const render = () => {
    harness.beginRender();
    return MessageRebuildMenu(props);
  };
  const findAll = (tree, predicate) => childElements(tree).filter(predicate);
  return {
    render,
    triggerOf: (tree) => findAll(tree, (el) => el.type === TriggerStub)[0],
    menuItemsOf: (tree) => findAll(tree, (el) => el.type === "button" && el.props?.role === "menuitem"),
    anchoredMenuOf: (tree) => findAll(tree, (el) => el.type === "__anchored-menu__")[0],
    click: (element) => element.props.onClick({ preventDefault: () => {}, stopPropagation: () => {} }),
  };
}

test("the trigger opens the shared anchored menu with both inspector modes; task_flow dispatches exactly once, anchored, and closes", async (t) => {
  const calls = [];
  const ui = mountRebuildMenu(t, { sessionId: "s1", anchorMessageId: "a2" }, calls);
  let tree = ui.render();
  const trigger = ui.triggerOf(tree);
  assert.equal(trigger.props.ariaLabel, chat.rebuildContextHere);
  assert.equal(trigger.props.className, "copy-btn icon");
  assert.equal(trigger.props["aria-haspopup"], "menu");
  assert.equal(trigger.props["aria-expanded"], false);
  assert.equal(ui.menuItemsOf(tree).length, 0, "the menu starts closed");
  assert.deepEqual(calls, []);

  ui.click(trigger);
  tree = ui.render();
  const anchored = ui.anchoredMenuOf(tree);
  assert.equal(anchored.props.open, true);
  assert.equal(anchored.props.role, "menu");
  assert.equal(anchored.props.align, "end");
  assert.equal(anchored.props.initialFocus, "selected");
  assert.equal(anchored.props.menuClassName, "context-menu message-rebuild-menu-popover");
  assert.equal(ui.triggerOf(tree).props["aria-expanded"], true);
  assert.deepEqual(
    ui.menuItemsOf(tree).map(textOf),
    [
      chat.contextRebuildModeTaskFlow + chat.contextRebuildModeTaskFlowHint,
      chat.contextRebuildModeMessageFlow + chat.contextRebuildModeMessageFlowHint,
    ],
    "both modes carry the inspector's labels and hints",
  );
  assert.deepEqual(calls, [], "opening the menu sends nothing");

  ui.click(ui.menuItemsOf(tree)[0]);
  tree = ui.render();
  assert.deepEqual(calls, [["s1", "task_flow", "a2"]], "task_flow dispatches exactly once with the anchor");
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "selecting a mode closes the menu");
  assert.equal(ui.menuItemsOf(tree).length, 0);
});

test("the shared roving-focus handler moves between rebuild items", async (t) => {
  const calls = [];
  const ui = mountRebuildMenu(t, { sessionId: "s1", anchorMessageId: "a2" }, calls);
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  tree = ui.render();
  const focused = [];
  const items = [{ focus: () => focused.push(0) }, { focus: () => focused.push(1) }];
  globalThis.document.activeElement = items[1];
  ui.anchoredMenuOf(tree).props.onMenuKeyDown({
    key: "ArrowDown",
    preventDefault: () => {},
    currentTarget: { querySelectorAll: () => items },
  });
  assert.deepEqual(focused, [0], "ArrowDown wraps from the last item to the first");
  assert.deepEqual(calls, []);
});

/* ------------------------------------------------------------------ */
/* 3. Anchor derivation from the real projection.                      */
/* ------------------------------------------------------------------ */

test("an anchored checkpoint mark renders after the anchor turn (cp-mid placement)", () => {
  const coord = (id, role, content, canonicalCoord) => ({
    id, role, content, status: "complete",
    createdAt: "2026-09-24T00:00:00.000Z", canonicalCoord,
  });
  const { entries } = buildTranscriptEntries(
    [
      coord("u1", "user", "First", 1),
      coord("a1", "assistant", "Reply one", 2),
      coord("u2", "user", "Second", 3),
      coord("a2", "assistant", "Reply two", 4),
    ],
    [{ id: "cp-anchor", throughMessageId: "a1", generation: 1, summaryTokens: 1, summarized: false, strategy: "task_flow", throughCoord: 2 }],
  );
  const kinds = entries.map((entry) => entry.kind);
  const markAt = kinds.indexOf("compaction");
  assert.ok(markAt > 0, entries.map((e) => e.kind).join(","));
  assert.equal(entries[markAt].mark.id, "cp-anchor");
  assert.equal(entries[markAt - 1].kind, "assistant-turn", "the mark sits after the anchor turn");
  assert.equal(entries[markAt + 1].kind === "message" && entries[markAt + 1].message.id, "u2");
});

/* ------------------------------------------------------------------ */
/* 4. Rendered runtime (Vite SSR, real modules).                       */
/* ------------------------------------------------------------------ */

const workspacePackageSource = (entry) =>
  fileURLToPath(new URL(`../../../packages/${entry}`, import.meta.url));

async function transcriptSsr(t) {
  const { createServer } = await import("vite");
  const { createInstance } = await import("i18next");
  const { I18nextProvider } = await import("react-i18next");
  // Zustand's server snapshot is frozen at store creation, so a real
  // `setState` after load never reaches an SSR render. The transcript graph
  // only reads `useAppStore` selectors during render, so stub that one
  // module with a selector over test-owned state the test replaces between
  // renders (same selector-over-plain-state shape as the harness layers).
  const appStoreStub = {
    name: "rebuild-menu-app-store-stub",
    enforce: "pre",
    resolveId(id) {
      return /(^|\/)app-store$/.test(id) ? "\0rebuild-menu-app-store" : null;
    },
    load(id) {
      if (id !== "\0rebuild-menu-app-store") return null;
      return `
        export const useAppStore = (selector) =>
          selector ? selector(globalThis.__rebuildMenuStoreState) : globalThis.__rebuildMenuStoreState;
        useAppStore.getState = () => globalThis.__rebuildMenuStoreState;
        useAppStore.setState = (partial) => {
          globalThis.__rebuildMenuStoreState = {
            ...globalThis.__rebuildMenuStoreState,
            ...(typeof partial === "function" ? partial(globalThis.__rebuildMenuStoreState) : partial),
          };
        };
        useAppStore.subscribe = () => () => {};
        export const SESSION_TRANSCRIPT_PAGE_SIZE = 100;
        export const SESSION_TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;
        export function pendingPermissionModeFor() { return undefined; }
        export function isDefaultSessionTitle() { return false; }
        export function materializeDraftSession(session) { return session; }
      `;
    },
  };
  globalThis.__rebuildMenuStoreState = { sessions: [] };
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    plugins: [appStoreStub],
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: {
      alias: [
        { find: /^@pi-desktop\/i18n$/, replacement: workspacePackageSource("i18n/src/index.ts") },
        {
          find: /^@pi-desktop\/i18n\/locale-info$/,
          replacement: workspacePackageSource("i18n/src/locale-info.ts"),
        },
        {
          find: /^@pi-desktop\/i18n\/locales\/en$/,
          replacement: workspacePackageSource("i18n/src/locales/en/index.ts"),
        },
        {
          find: /^@pi-desktop\/plugin-sdk$/,
          replacement: workspacePackageSource("plugin-sdk/src/index.ts"),
        },
      ],
    },
  });
  const originalDocument = globalThis.document;
  globalThis.document = { documentElement: { dataset: {} } };
  t.after(async () => {
    globalThis.document = originalDocument;
    await server.close();
  });
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  const loadModule = (path) => server.ssrLoadModule(path);
  const { SlotSessionProvider } = await loadModule("/src/plugins/renderer-slots/use-slots.tsx");
  return {
    load: loadModule,
    render(element, { sessionId = "session-1" } = {}) {
      return renderToStaticMarkup(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(SlotSessionProvider, { sessionId }, element),
        ),
      );
    },
  };
}

const ssrUser = (id) => ({
  id, role: "user", content: `Question ${id}`, status: "complete",
  createdAt: "2026-09-24T00:00:00.000Z",
});
const ssrAssistant = (id) => ({
  id, role: "assistant", content: `Answer ${id}`, status: "complete",
  createdAt: "2026-09-24T00:00:01.000Z",
});

test("a completed history turn carries the rebuild trigger only when rebuild is available for its session", async (t) => {
  const ssr = await transcriptSsr(t);
  const { AssistantTurn, lastTurnMessageId } = await ssr.load("/src/features/chat/transcript/AssistantTurn.tsx");
  // The SSR store is the stub from transcriptSsr: replacing this state is
  // what the next render's selectors see.
  const setSessions = (sessions) => { globalThis.__rebuildMenuStoreState = { sessions }; };
  t.after(() => setSessions([]));
  const { entries } = buildTranscriptEntries([ssrUser("u1"), ssrAssistant("a1"), ssrAssistant("a2")]);
  const turn = entries.find((entry) => entry.kind === "assistant-turn");
  assert.equal(lastTurnMessageId(turn), "a2", "the anchor is the turn's last message");

  setSessions([{ id: "session-1" }]);
  const available = ssr.render(React.createElement(AssistantTurn, { entry: turn, isActive: false }));
  const trigger = available.match(/<button[^>]*aria-label="Rebuild context here"[^>]*>/)?.[0];
  assert.ok(trigger, available);
  assert.match(trigger, /aria-haspopup="menu"/);
  assert.match(trigger, /aria-expanded="false"/);
  assert.match(available, /aria-label="Copy"/, "Copy remains beside the new entry");
  assert.doesNotMatch(available, /Delete message/, "no delete entry appears on the assistant turn");

  setSessions([{ id: "session-1", source: "pi-native" }]);
  const native = ssr.render(React.createElement(AssistantTurn, { entry: turn, isActive: false }));
  assert.doesNotMatch(native, /Rebuild context here/, "a pi-native session offers no anchored rebuild");

  const noMessageTurn = { parts: [{ kind: "activity", items: [] }] };
  assert.equal(lastTurnMessageId(noMessageTurn), undefined, "no message part means no anchor");
});

/* ------------------------------------------------------------------ */
/* 5. Locales.                                                         */
/* ------------------------------------------------------------------ */

test("every shipped locale carries the rebuild trigger label and the reused mode labels", () => {
  const keys = [
    "rebuildContextHere",
    "contextRebuildModeTaskFlow",
    "contextRebuildModeTaskFlowHint",
    "contextRebuildModeMessageFlow",
    "contextRebuildModeMessageFlowHint",
  ];
  for (const [code, catalog] of Object.entries(catalogs)) {
    for (const key of keys) {
      const value = catalog.chat?.[key];
      assert.equal(typeof value, "string", `${code} is missing chat.${key}`);
      assert.ok(value.trim().length > 0, `${code} chat.${key} is empty`);
    }
  }
});
