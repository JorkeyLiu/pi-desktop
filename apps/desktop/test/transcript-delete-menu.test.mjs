/**
 * Transcript delete scopes (user trash menu only).
 *
 * Three layers, all against the production component source:
 *  1. Interaction: `MessageDeleteMenu` is driven through its real handlers
 *     (trigger click, menuitem clicks, confirm clicks, Escape) on a small
 *     hooks harness that records every `deleteMessage` call the store mock
 *     receives, with the exact scope arguments. The open/close, focus,
 *     Escape, outside-press, and reposition lifecycle is the shared
 *     `AnchoredMenu` primitive's; the rendered geometry contract (body-level
 *     fixed surface, viewport-contained, hit-testable items, real mouse
 *     input) is proven by `scripts/e2e-transcript-delete.mjs`, which is the
 *     only layer that can see the production cascade.
 *  2. Gates on the rendered user row: the trash renders only for an editable
 *     top-level user message, disabled while running, never for a protected
 *     session message.
 *  3. Rendered runtime (Vite SSR, real modules): a completed assistant turn
 *     never carries a delete action — in history or as the tail, ordinary or
 *     revision-bearing — while its Copy/Fork/Regenerate actions remain and
 *     the owning user row keeps its trash (whose menu retains the
 *     delete-after scope, proven in layer 1).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { isViewableImageAttachment, splitInlineContent } from "@pi-desktop/shared";
import { getExtraMessageAttachments } from "../src/features/chat/transcript/extra-attachments.ts";

// The locale sources are read straight from `packages/i18n/src` so the test
// works before the shared package build exists. `zh-CN` imports `en` for its
// type constraint, so that one specifier resolves to the already-loaded `en`.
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

const flush = () => new Promise((resolve) => setImmediate(resolve));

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

const messageRowFile = new URL("../src/features/chat/transcript/MessageRow.tsx", import.meta.url);
// The shared roving-focus handler the delete menu now imports; the real
// module loads (its react import is type-only and erased).
const { onMenuKeyDown } = load(
  new URL("../src/features/chat/transcript/menu-keyboard.ts", import.meta.url),
  { react: {} },
);

/* ------------------------------------------------------------------ */
/* 1. Interaction harness: a minimal hooks renderer over element     */
/*    objects, so real click/key handlers run without a DOM.          */
/* ------------------------------------------------------------------ */


const TriggerStub = function TooltipButton() {};
const ButtonStub = function Button() {};
const BackdropStub = function OverlayBackdrop() {};
// The shared anchored-menu primitive stands in for its real self here: the
// harness proves MessageDeleteMenu's own wiring (open state, scope items,
// confirm flow) through the same props the primitive receives, while the
// primitive's measured/portal behavior is covered by its own suites and by
// the rendered Electron geometry phase. It renders the trigger plus, while
// open, the menu children so item handlers stay reachable.
const AnchoredMenuStub = function AnchoredMenu(props) {
  const { open, trigger, children } = props ?? {};
  return {
    type: "__anchored-menu__",
    props: {
      ...props,
      open,
      trigger: typeof trigger === "function" ? trigger({ current: null }) : trigger,
      // The real primitive mounts the portaled surface only while open.
      children: open ? children : undefined,
    },
  };
};
const NullStub = () => null;

function createHooksHarness() {
  const slots = [];
  const effectSlots = [];
  let cursor = 0;
  let pendingEffects = [];

  const api = {
    Fragment: "__fragment",
    memo: (type) => type,
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
    }),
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
    useLayoutEffect(fn, deps) {
      pendingEffects.push({ index: cursor++, fn, deps });
    },
    useEffect(fn, deps) {
      pendingEffects.push({ index: cursor++, fn, deps });
    },
  };

  const depsChanged = (a, b) =>
    !a || !b || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));

  function runEffects() {
    for (const effect of pendingEffects) {
      const previous = effectSlots[effect.index];
      if (previous && !depsChanged(previous.deps, effect.deps)) continue;
      previous?.cleanup?.();
      const cleanup = effect.fn();
      effectSlots[effect.index] = {
        deps: effect.deps,
        cleanup: typeof cleanup === "function" ? cleanup : undefined,
      };
    }
    pendingEffects = [];
  }

  return { api, runEffects, unmount: () => { for (const slot of effectSlots) slot?.cleanup?.(); }, beginRender: () => { cursor = 0; pendingEffects = []; } };
}

const childElements = (node, out = []) => {
  if (Array.isArray(node)) {
    for (const child of node) childElements(child, out);
  } else if (node && typeof node === "object" && "type" in node) {
    // The harness never invokes component types on its own; expand the
    // anchored-menu stub so its trigger render-prop output is reachable.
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

/** Mounts MessageDeleteMenu with recording hooks and a fake window. */
function mountDeleteMenu(tContext, props, { calls, optionCalls = [], deleteOptions = null }) {
  const harness = createHooksHarness();
  const listeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  globalThis.window = fakeWindow;
  globalThis.document = { activeElement: null };
  tContext.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });

  const store = {
    deleteMessage: async (...args) => {
      calls.push(args);
    },
    loadDeleteMessageOptions: async (messageId, signal) => {
      optionCalls.push([messageId]);
      return typeof deleteOptions === "function" ? deleteOptions(messageId, signal) : deleteOptions;
    },
  };
  const sharedStub = {
    CopyButton: NullStub,
    FileRefChip: NullStub,
    LinkifiedText: ({ text }) => text,
    MessageAttachmentImage: NullStub,
    MessageTimestamp: NullStub,
  };
  const { MessageDeleteMenu } = load(messageRowFile, {
    react: harness.api,
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props: props ?? {} }),
      jsxs: (type, props) => ({ type, props: props ?? {} }),
      Fragment: "__fragment",
    },
    "react-i18next": { useTranslation: () => ({ t }) },
    "@pi-desktop/shared": { isViewableImageAttachment, splitInlineContent },
    "../../../hooks/use-preview-target": { useOpenChatFileRef: () => () => {} },
    "../../../lib/chat-links": { splitChatText: () => [] },
    "../../../lib/remote-session-safety": {
      sessionAllows: () => true,
      isRemoteSession: () => false,
      safeSessionSummary: (value) => value,
    },
    "../../../lib/session-index": { sessionSummaryById: () => undefined },
    "../../../lib/session-panes": { resolveCurrentProjectPath: () => undefined },
    "../../../plugins/renderer-slots/use-slots": { useSlotSessionId: () => "local-session" },
    "../../../plugins/renderer-slots/slot-message": { slotMessage: () => undefined },
    "../../../components/Markdown": { Markdown: NullStub },
    "../../../components/ImageViewer": { ImageViewer: NullStub },
    "../../../components/icons": new Proxy({}, { get: () => NullStub }),
    "../../../components/ui": {
      TooltipButton: TriggerStub,
      Button: ButtonStub,
      OverlayBackdrop: BackdropStub,
      portalOverlay: (node) => node,
    },
    "../../../components/settings/AnchoredMenu": { AnchoredMenu: AnchoredMenuStub },
    "./shared": sharedStub,
    "./TranscriptMenu": { useTranscriptMenu: () => () => {} },
    "./menu-keyboard": { onMenuKeyDown },
    "./ActionBarSlots": { ActionSlotSide: NullStub },
    "./UserMessageEditor": { UserMessageEditor: NullStub },
    "./SessionMessageOrigin": { SessionMessageOrigin: NullStub },
    "./useMessageImageViewer": {
      useMessageImageViewer: () => ({
        dialog: null,
        open: () => {},
        select: () => {},
        close: () => {},
        retry: () => {},
        restoreFocus: () => {},
      }),
    },
    "./extra-attachments": { getExtraMessageAttachments },
    "./attachment-open-routing": { openRoutedAttachment: () => {} },
    "../../../stores/app-store": { useAppStore: (selector) => selector(store) },
  });

  const render = () => {
    harness.beginRender();
    const tree = MessageDeleteMenu(props);
    harness.runEffects();
    return tree;
  };
  const findAll = (tree, predicate) => childElements(tree).filter(predicate);
  const triggerOf = (tree) => findAll(tree, (el) => el.type === TriggerStub)[0];
  const menuItemsOf = (tree) =>
    findAll(tree, (el) => el.type === "button" && el.props?.role === "menuitem");
  const dialogOf = (tree) =>
    findAll(tree, (el) => el.type === "div" && el.props?.role === "alertdialog")[0];
  const anchoredMenuOf = (tree) => findAll(tree, (el) => el.type === "__anchored-menu__")[0];
  const closeMenu = (tree) => anchoredMenuOf(tree).props.open && anchoredMenuOf(tree).props.onClose?.();
  const dialogButtonOf = (tree, label) =>
    findAll(tree, (el) => el.type === ButtonStub && textOf(el) === label)[0];
  const click = (element) => element.props.onClick({ preventDefault: () => {}, stopPropagation: () => {} });
  const pressEscape = () => {
    for (const fn of [...(listeners.get("keydown") ?? [])]) {
      fn({ key: "Escape", preventDefault: () => {} });
    }
  };

  return { render, triggerOf, menuItemsOf, dialogOf, dialogButtonOf, click, pressEscape, listeners, anchoredMenuOf, closeMenu, unmount: () => harness.unmount(), optionCalls };
}

const multiVersionUser = { id: "u1", revisionCount: 99, activeRevision: 99 };
const settle = async () => { await flush(); await flush(); await flush(); };
const hostOptions = (scopes, extra = {}) => ({
  ok: true,
  sessionId: "local-session",
  messageId: "u1",
  scopes,
  revisionCount: extra.revisionCount ?? 1,
  activeRevision: extra.activeRevision ?? 1,
});

test("the user trash queries the host on click, then opens the scoped menu; revision uses the host-resolved active revision", async (t) => {
  const calls = [];
  const optionCalls = [];
  const ui = mountDeleteMenu(t, { message: multiVersionUser }, {
    calls, optionCalls,
    deleteOptions: hostOptions(["revision", "turn", "after"], { revisionCount: 3, activeRevision: 2 }),
  });

  let tree = ui.render();
  const trigger = ui.triggerOf(tree);
  assert.equal(trigger.props.ariaLabel, chat.deleteMessage);
  assert.equal(trigger.props["aria-haspopup"], "menu");
  assert.equal(trigger.props["aria-expanded"], false);
  assert.deepEqual(optionCalls, [], "rendering never queries the host");
  assert.equal(ui.menuItemsOf(tree).length, 0, "the menu starts closed");
  assert.equal(ui.dialogOf(tree), undefined);

  ui.click(trigger);
  await settle();
  tree = ui.render();
  assert.deepEqual(optionCalls, [["u1"]], "one host query per trigger click");
  const anchored = ui.anchoredMenuOf(tree);
  assert.equal(anchored.props.open, true, "the anchored menu is open");
  assert.equal(anchored.props.role, "menu");
  assert.equal(anchored.props.align, "end", "the menu right-aligns to its trash trigger");
  assert.equal(anchored.props.side, undefined, "the menu takes the primitive's default side (below the trigger), never a caller-forced top");
  assert.equal(anchored.props.menuClassName, "context-menu message-delete-menu-popover");
  assert.equal(ui.triggerOf(tree).props["aria-expanded"], true);
  assert.deepEqual(ui.menuItemsOf(tree).map(textOf), [chat.deleteCurrentVersion, chat.deleteThisTurn, chat.deleteAfterThisTurn]);

  ui.click(ui.menuItemsOf(tree)[0]);
  tree = ui.render();
  const dialog = ui.dialogOf(tree);
  assert.ok(dialog, "the revision scope asks for confirmation");
  assert.equal(dialog.props["aria-modal"], "true");
  assert.match(textOf(dialog), /Delete this version\?/);
  assert.deepEqual(calls, [], "nothing is deleted before confirmation");

  ui.click(ui.dialogButtonOf(tree, chat.cancelDelete));
  tree = ui.render();
  assert.equal(ui.dialogOf(tree), undefined, "cancel closes the confirmation");
  assert.deepEqual(calls, []);

  // A repeat click after cancel re-queries the host rather than reusing the
  // previous answer (the transcript may have changed since).
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.equal(optionCalls.length, 2, "the repeat click queries again");
  ui.click(ui.menuItemsOf(tree)[0]);
  tree = ui.render();
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await settle();
  tree = ui.render();
  assert.equal(ui.dialogOf(tree), undefined, "the confirmation closes after deleting");
  assert.deepEqual(calls, [["u1", "revision", 2]], "the host-resolved active revision is named, never the row's");
});

test("host scopes [turn, after] open a two-item menu and the turn scope confirms from it", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u2" } }, {
    calls,
    deleteOptions: { ...hostOptions(["turn", "after"]), messageId: "u2" },
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.deepEqual(ui.menuItemsOf(tree).map(textOf), [chat.deleteThisTurn, chat.deleteAfterThisTurn]);
  ui.click(ui.menuItemsOf(tree)[0]);
  tree = ui.render();
  assert.ok(ui.dialogOf(tree), "the turn scope asks for confirmation before deleting");
  assert.deepEqual(calls, []);
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await settle();
  assert.deepEqual(calls, [["u2", "turn"]], "the menu passes the explicit turn scope, never the legacy omitted scope");
});

test("host scopes [turn] only (single visible turn, long same-turn trace): no menu, direct confirmation", async (t) => {
  const calls = [];
  const optionCalls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u2" } }, {
    calls, optionCalls,
    deleteOptions: { ...hostOptions(["turn"]), messageId: "u2" },
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "one host scope never opens a menu");
  assert.equal(ui.menuItemsOf(tree).length, 0);
  const dialog = ui.dialogOf(tree);
  assert.ok(dialog, "the single host scope opens its confirmation directly");
  assert.match(textOf(dialog), /Delete this turn\?/);
  assert.deepEqual(calls, [], "nothing is deleted before confirmation");
  ui.click(ui.dialogButtonOf(tree, chat.cancelDelete));
  tree = ui.render();
  assert.equal(ui.dialogOf(tree), undefined, "cancel closes the confirmation");
  assert.deepEqual(calls, []);
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.equal(optionCalls.length, 2, "the confirmed attempt re-queries");
  assert.ok(ui.dialogOf(tree), "the confirmation reopens on the confirmed attempt");
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await settle();
  assert.deepEqual(calls, [["u2", "turn"]]);
});

test("a repeat click re-reads host scopes: [turn, after] becoming [turn] goes straight to confirmation", async (t) => {
  const calls = [];
  let query = 0;
  const ui = mountDeleteMenu(t, { message: { id: "u4" } }, {
    calls,
    deleteOptions: () => ({ ...hostOptions(query++ === 0 ? ["turn", "after"] : ["turn"]), messageId: "u4" }),
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.equal(ui.menuItemsOf(tree).length, 2, "first answer offers the choice");
  ui.click(ui.triggerOf(tree));
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "trigger click while open closes the menu");
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.ok(ui.dialogOf(tree), "the refreshed single-scope answer confirms directly, with no stale menu");
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await settle();
  assert.deepEqual(calls, [["u4", "turn"]]);
});

test("the after scope from the user menu confirms that the selected question and reply stay", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u3" } }, {
    calls,
    deleteOptions: { ...hostOptions(["turn", "after"]), messageId: "u3" },
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  ui.click(ui.menuItemsOf(tree)[1]);
  tree = ui.render();
  assert.ok(ui.dialogOf(tree), "the after scope asks for confirmation");
  assert.match(textOf(ui.dialogOf(tree)), /This question and its reply stay/);
  assert.deepEqual(calls, []);
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await settle();
  assert.deepEqual(calls, [["u3", "after"]]);
});

test("arrow keys move between items on the anchored surface, and its close prop dismisses without deleting", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: multiVersionUser }, {
    calls,
    deleteOptions: hostOptions(["revision", "turn", "after"], { revisionCount: 3, activeRevision: 2 }),
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  const anchored = ui.anchoredMenuOf(tree);
  assert.equal(anchored.props.open, true);
  const focused = [];
  const fakeItem = () => ({ focus: () => focused.push(true) });
  const items = [fakeItem(), fakeItem(), fakeItem()];
  globalThis.document.activeElement = items[0];
  anchored.props.onMenuKeyDown({
    key: "ArrowDown",
    preventDefault: () => {},
    currentTarget: { querySelectorAll: () => items },
  });
  assert.equal(focused.length, 1, "ArrowDown moves focus to the next item");
  ui.closeMenu(tree);
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "the primitive's close request closes the menu");
  assert.equal(ui.menuItemsOf(tree).length, 0);
  assert.deepEqual(calls, []);
});

test("MessageDeleteMenu is user-menu-only: it opens the scoped menu (including after), never an assistant-style direct after confirmation", async (t) => {
  const calls = [];
  // A stray `variant` prop must not resurrect the removed assistant
  // variant: the only delete surface is the user row's scoped menu.
  const ui = mountDeleteMenu(t, { message: { id: "u9" }, variant: "after" }, {
    calls,
    deleteOptions: { ...hostOptions(["turn", "after"]), messageId: "u9" },
  });
  let tree = ui.render();
  const trigger = ui.triggerOf(tree);
  assert.equal(trigger.props.ariaLabel, chat.deleteMessage, "the trigger names the user delete menu, not the assistant delete-after action");
  assert.equal(trigger.props["aria-haspopup"], "menu");
  ui.click(trigger);
  await settle();
  tree = ui.render();
  assert.deepEqual(ui.menuItemsOf(tree).map(textOf), [chat.deleteThisTurn, chat.deleteAfterThisTurn], "the after scope is reached through the user menu");
  assert.equal(ui.dialogOf(tree), undefined, "no direct assistant-style confirmation opens");
  ui.click(ui.menuItemsOf(tree)[1]);
  tree = ui.render();
  assert.ok(ui.dialogOf(tree), "selecting after in the user menu asks for confirmation");
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await settle();
  assert.deepEqual(calls, [["u9", "after"]]);
});

test("a failed host query (older host) opens no menu and deletes nothing", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u5" } }, {
    calls,
    deleteOptions: () => { throw Object.assign(new Error("method not found: session.deleteMessageOptions"), { code: "METHOD_NOT_FOUND" }); },
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "no menu on query failure");
  assert.equal(ui.menuItemsOf(tree).length, 0);
  assert.equal(ui.dialogOf(tree), undefined, "no confirmation on query failure");
  assert.deepEqual(calls, []);
  assert.equal(ui.triggerOf(tree).props.disabled, false, "the trigger is usable again after the failure settles");
});

test("duplicate clicks while the host query is in flight query once", async (t) => {
  const calls = [];
  const optionCalls = [];
  let resolveOptions;
  const ui = mountDeleteMenu(t, { message: { id: "u6" } }, {
    calls, optionCalls,
    deleteOptions: () => new Promise((resolve) => { resolveOptions = resolve; }),
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  ui.click(ui.triggerOf(tree));
  ui.click(ui.triggerOf(tree));
  assert.equal(optionCalls.length, 1, "in-flight duplicate clicks do not re-query");
  resolveOptions({ ...hostOptions(["turn"]), messageId: "u6" });
  await settle();
  tree = ui.render();
  assert.ok(ui.dialogOf(tree), "the single settled answer still confirms directly");
});

test("a host answer arriving after disposal (session switch) opens nothing", async (t) => {
  const calls = [];
  let resolveOptions;
  const ui = mountDeleteMenu(t, { message: { id: "u7" } }, {
    calls,
    deleteOptions: () => new Promise((resolve) => { resolveOptions = resolve; }),
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  ui.unmount();
  resolveOptions({ ...hostOptions(["turn", "after"]), messageId: "u7" });
  await settle();
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "a stale answer cannot open the menu");
  assert.equal(ui.dialogOf(tree), undefined);
  assert.deepEqual(calls, []);
});

test("activating another revision while the scope query is in flight discards the stale answer; a fresh click queries the new state", async (t) => {
  const calls = [];
  const optionCalls = [];
  let resolveOptions;
  let first = true;
  const props = { message: { id: "u9", revisionCount: 2, activeRevision: 2 } };
  const ui = mountDeleteMenu(t, props, {
    calls, optionCalls,
    deleteOptions: () => {
      if (first) {
        first = false;
        return new Promise((resolve) => { resolveOptions = resolve; });
      }
      return { ...hostOptions(["turn"]), messageId: "u9" };
    },
  });
  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  assert.equal(optionCalls.length, 1, "the click starts one host query");
  // Revision activation: same root id, replacement anchor object.
  props.message = { id: "u9", revisionCount: 2, activeRevision: 1 };
  tree = ui.render();
  resolveOptions({ ...hostOptions(["revision", "turn"], { revisionCount: 2, activeRevision: 2 }), messageId: "u9" });
  await settle();
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "stale scopes must not open the menu");
  assert.equal(ui.dialogOf(tree), undefined, "stale scopes must not open a confirmation");
  assert.deepEqual(calls, [], "nothing is deleted from a stale answer");
  // A fresh click queries the current state and acts on the new answer.
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.equal(optionCalls.length, 2, "the fresh click re-queries");
  assert.ok(ui.dialogOf(tree), "the current single-scope answer confirms directly");
  assert.deepEqual(calls, [], "still nothing deleted before confirmation");
});

test("a disabled (running) delete affordance does not query or delete", async (t) => {
  const calls = [];
  const optionCalls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u8" }, disabled: true }, {
    calls, optionCalls,
    deleteOptions: { ...hostOptions(["turn", "after"]), messageId: "u8" },
  });
  let tree = ui.render();
  assert.equal(ui.triggerOf(tree).props.disabled, true);
  ui.click(ui.triggerOf(tree));
  await settle();
  tree = ui.render();
  assert.deepEqual(optionCalls, [], "no query while running");
  assert.equal(ui.dialogOf(tree), undefined);
  assert.deepEqual(calls, []);
});

test("parseDeleteMessageOptions rejects malformed host answers instead of guessing", () => {
  const { parseDeleteMessageOptions } = load(new URL("../src/lib/delete-message-options.ts", import.meta.url), {
    "@pi-desktop/shared": {},
  });
  const base = { ok: true, sessionId: "s1", messageId: "u1", scopes: ["turn"], revisionCount: 1, activeRevision: 1 };
  assert.deepEqual(parseDeleteMessageOptions(base, "s1", "u1"), base);
  assert.deepEqual(
    parseDeleteMessageOptions({ ...base, scopes: ["after", "turn"], revisionCount: 2, activeRevision: 2 }, "s1", "u1")?.scopes,
    ["turn", "after"],
    "scopes normalize to canonical order",
  );
  assert.equal(parseDeleteMessageOptions({ ...base, sessionId: "s2" }, "s1", "u1"), null, "foreign session");
  assert.equal(parseDeleteMessageOptions({ ...base, messageId: "u2" }, "s1", "u1"), null, "foreign message");
  assert.equal(parseDeleteMessageOptions({ ...base, scopes: ["everything"] }, "s1", "u1"), null, "unknown scope");
  assert.equal(parseDeleteMessageOptions({ ...base, scopes: ["turn", "turn"] }, "s1", "u1"), null, "repeated scope");
  assert.equal(parseDeleteMessageOptions({ ...base, scopes: ["after"] }, "s1", "u1"), null, "missing always-present turn");
  assert.equal(parseDeleteMessageOptions({ ...base, scopes: ["revision", "turn"], revisionCount: 1, activeRevision: 1 }, "s1", "u1"), null, "revision without multiple versions");
  assert.equal(parseDeleteMessageOptions({ ...base, scopes: ["revision", "turn"], revisionCount: 2, activeRevision: 3 }, "s1", "u1"), null, "active revision outside the family");
  assert.equal(parseDeleteMessageOptions(null, "s1", "u1"), null);
});

/* ------------------------------------------------------------------ */
/* 2. Rendered user-row gates (static markup, production row).        */
/* ------------------------------------------------------------------ */

let allowEdit = true;
const staticStore = {
  sessions: [],
  prepareUserMessageEdit: async () => null,
  editUserMessage: async () => true,
  activateMessageRevision: async () => {},
  deleteMessage: async () => {},
  loadDeleteMessageOptions: async () => null,
  showToast: () => {},
};
const StaticIcon = () => React.createElement("svg", { "aria-hidden": true });
const StaticTooltipButton = ({ children, ariaLabel, tooltip, ...props }) =>
  React.createElement("button", { ...props, "aria-label": ariaLabel ?? tooltip }, children);

const { MessageRow } = load(messageRowFile, {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "react-i18next": { useTranslation: () => ({ t }) },
  "@pi-desktop/shared": { isViewableImageAttachment, splitInlineContent },
  "../../../hooks/use-preview-target": { useOpenChatFileRef: () => () => {} },
  "../../../lib/chat-links": { splitChatText: () => [] },
  "../../../lib/remote-session-safety": {
    sessionAllows: () => allowEdit,
    isRemoteSession: () => false,
    safeSessionSummary: (value) => value,
  },
  "../../../lib/session-index": { sessionSummaryById: () => undefined },
  "../../../lib/session-panes": { resolveCurrentProjectPath: () => undefined },
  "../../../plugins/renderer-slots/use-slots": { useSlotSessionId: () => "local-session" },
  "../../../plugins/renderer-slots/slot-message": { slotMessage: () => undefined },
  "../../../components/Markdown": { Markdown: ({ source }) => source },
  "../../../components/ImageViewer": { ImageViewer: () => null },
  "../../../components/icons": new Proxy({}, { get: () => StaticIcon }),
  "../../../components/ui": {
    TooltipButton: StaticTooltipButton,
    Button: NullStub,
    OverlayBackdrop: NullStub,
    portalOverlay: (node) => node,
  },
  "../../../components/settings/AnchoredMenu": {
    AnchoredMenu: ({ trigger }) => trigger({ current: null }),
  },
  "./shared": {
    CopyButton: ({ label }) => React.createElement("button", { "aria-label": label }),
    FileRefChip: () => null,
    LinkifiedText: ({ text }) => text,
    MessageAttachmentImage: () => null,
    MessageTimestamp: () => null,
  },
  "./TranscriptMenu": { useTranscriptMenu: () => () => {} },
  "./ActionBarSlots": { ActionSlotSide: () => null },
  "./menu-keyboard": { onMenuKeyDown },
  "./UserMessageEditor": { UserMessageEditor: () => null },
  "./SessionMessageOrigin": { SessionMessageOrigin: () => null },
  "./useMessageImageViewer": {
    useMessageImageViewer: () => ({
      dialog: null,
      open: () => {},
      select: () => {},
      close: () => {},
      retry: () => {},
      restoreFocus: () => {},
    }),
  },
  "./extra-attachments": { getExtraMessageAttachments },
  "./attachment-open-routing": { openRoutedAttachment: () => {} },
  "../../../stores/app-store": { useAppStore: (selector) => selector(staticStore) },
});

const rowUser = {
  id: "u1",
  role: "user",
  content: "Ship it",
  status: "complete",
  createdAt: "2026-09-24T00:00:00.000Z",
  revisionCount: 3,
  activeRevision: 2,
};
const renderRow = (message, isRunning = false) =>
  renderToStaticMarkup(React.createElement(MessageRow, { message, isRunning }));

test("an editable user row renders the trash as a menu trigger, closed", () => {
  allowEdit = true;
  const html = renderRow(rowUser);
  const trigger = html.match(/<button[^>]*aria-label="Delete message"[^>]*>/)?.[0];
  assert.ok(trigger, html);
  assert.match(trigger, /aria-haspopup="menu"/);
  assert.match(trigger, /aria-expanded="false"/);
  assert.doesNotMatch(html, /role="menuitem"/, "no menu items before the trash is used");
  assert.doesNotMatch(html, /role="alertdialog"/);
});

test("the trash is disabled while the session is running", () => {
  allowEdit = true;
  const html = renderRow(rowUser, true);
  const trigger = html.match(/<button[^>]*aria-label="Delete message"[^>]*>/)?.[0];
  assert.ok(trigger, html);
  assert.match(trigger, /disabled=""/);
});

test("a steering or nested-parent user row keeps edit but never renders the trash the host would refuse", () => {
  allowEdit = true;
  for (const [label, extra] of [
    ["steering", { steering: true }],
    ["nested-parent", { nestedParentToolCallId: "call-parent" }],
    ["child", { parentToolCallId: "call-parent" }],
  ]) {
    const html = renderRow({ ...rowUser, ...extra });
    assert.doesNotMatch(html, /aria-label="Delete message"/, `a ${label} user row must not offer scoped delete (host anchor rule)`);
    assert.match(html, /aria-label="Edit and resend"/, `a ${label} user row keeps its edit affordance`);
  }
});

test("a protected session message never renders the trash, and a read-only session renders none either", () => {
  allowEdit = true;
  const delivered = {
    ...rowUser,
    sessionMessage: {
      messageId: "d1",
      sourceSessionId: "session-0",
      sourceTitle: "Parent review",
      targetSessionId: "session-1",
      kind: "task",
    },
  };
  assert.doesNotMatch(renderRow(delivered), /aria-label="Delete message"/);

  allowEdit = false;
  assert.doesNotMatch(renderRow(rowUser), /aria-label="Delete message"/);
  allowEdit = true;
});

/* ------------------------------------------------------------------ */
/* 3. Rendered runtime: assistant rows never carry a delete action    */
/*    (ordinary/revision, history/tail) through the real projection   */
/*    and rows (Vite SSR); Copy/Fork/Regenerate and the user trash    */
/*    remain.                                                         */
/* ------------------------------------------------------------------ */

const workspacePackageSource = (entry) =>
  fileURLToPath(new URL(`../../../packages/${entry}`, import.meta.url));

/**
 * Vite SSR over the production transcript modules, with the workspace
 * packages that are not built yet resolved to their TypeScript source. Server
 * rendering runs no effects: what the test sees is the first frame of a mount.
 */
async function transcriptSsr(t) {
  const { createServer } = await import("vite");
  const { createInstance } = await import("i18next");
  const { I18nextProvider } = await import("react-i18next");
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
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
  // `useThemeMode` reads the theme off the document during render.
  globalThis.document = { documentElement: { dataset: {} } };
  t.after(async () => {
    globalThis.document = originalDocument;
    await server.close();
  });

  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  const load = (path) => server.ssrLoadModule(path);
  const { SlotSessionProvider } = await load("/src/plugins/renderer-slots/use-slots.tsx");
  return {
    load,
    render(element, { sessionId = "session-1" } = {}) {
      const inSession =
        sessionId === null ? element : React.createElement(SlotSessionProvider, { sessionId }, element);
      return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n }, inSession));
    },
  };
}

const userMsg = (id, extra = {}) => ({
  id,
  role: "user",
  content: `Question ${id}`,
  status: "complete",
  createdAt: "2026-09-24T00:00:00.000Z",
  ...extra,
});
const assistantMsg = (id) => ({
  id,
  role: "assistant",
  content: `Answer ${id}`,
  status: "complete",
  createdAt: "2026-09-24T00:00:01.000Z",
});

test("a completed assistant turn never carries a delete action (history or tail, ordinary or revision-bearing), while Copy/Fork/Regenerate and the user trash remain", async (t) => {
  const ssr = await transcriptSsr(t);
  const { TranscriptHistory, TranscriptTail, AssistantTurn } = await ssr.load(
    "/src/features/chat/transcript/AssistantTurn.tsx",
  );
  const { buildTranscriptEntries } = await ssr.load("/src/lib/assistant-turns.ts");
  const { snapshotSequenceOf } = await ssr.load("/src/lib/snapshot-collections.ts");

  const renderHistory = (messages) => {
    const { entries } = buildTranscriptEntries(messages);
    return { html: ssr.render(React.createElement(TranscriptHistory, { entries: snapshotSequenceOf(entries), isRunning: false })), entries };
  };
  const assertNoAssistantDelete = (html, label) => {
    assert.doesNotMatch(html, /Delete everything after this turn/, `${label}: no assistant delete-after action`);
  };
  const assertAssistantActionsRemain = (html, label) => {
    assert.match(html, /aria-label="Copy"/, `${label}: Copy remains`);
    assert.match(html, /aria-label="Branch from this reply"/, `${label}: Fork remains`);
    assert.match(html, /aria-label="Regenerate"/, `${label}: Regenerate remains`);
  };

  // Ordinary completed history turn.
  const normal = renderHistory([userMsg("u1"), assistantMsg("a1")]);
  assertNoAssistantDelete(normal.html, "ordinary history");
  assertAssistantActionsRemain(normal.html, "ordinary history");
  assert.match(normal.html, /aria-label="Delete message"/, "the user row keeps its own trash");

  // Revision-bearing turn (multi-version owning user row).
  const revision = renderHistory([
    userMsg("u1", { revisionCount: 2, activeRevision: 2 }),
    assistantMsg("a1"),
  ]);
  assertNoAssistantDelete(revision.html, "revision history");
  assertAssistantActionsRemain(revision.html, "revision history");
  assert.match(revision.html, /aria-label="Delete message"/, "the revision-bearing user row keeps its trash");

  // Partial window, system-interposed, and protected-owner shapes: still no
  // assistant delete (there is no assistant delete entry at all now).
  assertNoAssistantDelete(renderHistory([assistantMsg("a1")]).html, "partial window");
  assertNoAssistantDelete(renderHistory([
    userMsg("u1"),
    { id: "s1", role: "system", content: "A system note", status: "complete", createdAt: "2026-09-24T00:00:00.500Z" },
    assistantMsg("a1"),
  ]).html, "system-interposed");
  const protectedUser = {
    ...userMsg("u1"),
    sessionMessage: {
      messageId: "d1",
      sourceSessionId: "session-0",
      sourceTitle: "Parent review",
      targetSessionId: "session-1",
      kind: "task",
    },
  };
  assertNoAssistantDelete(renderHistory([protectedUser, assistantMsg("a1")]).html, "protected owner");

  // The tail surface and the direct component: no delete either, and a
  // stray legacy `deleteAfterAnchor` prop must not resurrect one.
  const { entries } = buildTranscriptEntries([userMsg("u1"), assistantMsg("a1")]);
  const turnEntry = entries.find((entry) => entry.kind === "assistant-turn");
  const tailHtml = ssr.render(React.createElement(TranscriptTail, {
    entry: turnEntry, isRunning: false, isActive: false,
  }));
  assertNoAssistantDelete(tailHtml, "tail");
  assert.doesNotMatch(tailHtml, /Delete message/, "tail: no trash on the assistant turn");
  assertAssistantActionsRemain(tailHtml, "tail");
  const directHtml = ssr.render(React.createElement(AssistantTurn, {
    entry: turnEntry, isActive: false, deleteAfterAnchor: userMsg("u1"),
  }));
  assertNoAssistantDelete(directHtml, "direct AssistantTurn with stray legacy anchor prop");
  assertAssistantActionsRemain(directHtml, "direct AssistantTurn");
  assert.doesNotMatch(directHtml, /Delete message/, "direct: no trash on the assistant turn");

  // Scope availability is not read off the rendered sequence: every
  // rendered user trash starts as a menu trigger, and the host query on
  // click decides between direct confirmation and the menu.
  const twoTurns = renderHistory([userMsg("u1"), assistantMsg("a1"), userMsg("u2"), assistantMsg("a2")]);
  assertNoAssistantDelete(twoTurns.html, "two completed turns");
  const trashTriggers = twoTurns.html.match(/<button[^>]*aria-label="Delete message"[^>]*>/g) ?? [];
  assert.equal(trashTriggers.length, 2, "both user rows carry a trash");
  for (const trigger of trashTriggers) {
    assert.match(trigger, /aria-haspopup="menu"/, "pre-query trigger surface is uniform; the host decides on click");
    assert.match(trigger, /aria-expanded="false"/);
  }
});

test("every shipped locale carries the delete scope labels", () => {
  const keys = [
    "deleteMessage",
    "deleteCurrentVersion",
    "deleteCurrentVersionConfirmTitle",
    "deleteCurrentVersionConfirmBody",
    "deleteThisTurn",
    "deleteThisTurnConfirmTitle",
    "deleteThisTurnConfirmBody",
    "deleteAfterThisTurn",
    "deleteAfterThisTurnConfirmTitle",
    "deleteAfterThisTurnConfirmBody",
    "confirmDelete",
    "deleteMessageOptionsUnavailable",
    "cancelDelete",
  ];
  for (const [code, catalog] of Object.entries(catalogs)) {
    for (const key of keys) {
      const value = catalog.chat?.[key];
      assert.equal(typeof value, "string", `${code} is missing chat.${key}`);
      assert.ok(value.trim().length > 0, `${code} chat.${key} is empty`);
    }
    // No scope label may carry a reconstructed count: the visible window is
    // not the whole transcript, so a number would misstate the deletion.
    for (const key of keys) {
      assert.doesNotMatch(catalog.chat[key], /\{\{\w+\}\}/, `${code} chat.${key} must not interpolate a count`);
    }
  }
});
