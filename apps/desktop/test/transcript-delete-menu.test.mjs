/**
 * Transcript delete scopes (user trash menu + assistant toolbar action).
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
 *  3. Rendered runtime (Vite SSR, real modules): the assistant toolbar gains
 *     the delete-after action only when the turn's owning visible top-level
 *     user row is mounted immediately before it — never for a partial window
 *     opening on the turn, a system fragment, or a protected row.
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

  return { api, runEffects, beginRender: () => { cursor = 0; pendingEffects = []; } };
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
function mountDeleteMenu(tContext, props, { calls }) {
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

  return { render, triggerOf, menuItemsOf, dialogOf, dialogButtonOf, click, pressEscape, listeners, anchoredMenuOf, closeMenu };
}

const multiVersionUser = { id: "u1", revisionCount: 3, activeRevision: 2 };

test("the user trash opens the scoped menu and the current-version scope confirms before deleting", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: multiVersionUser, hasAfter: true }, { calls });

  let tree = ui.render();
  const trigger = ui.triggerOf(tree);
  assert.equal(trigger.props.ariaLabel, chat.deleteMessage);
  assert.equal(trigger.props["aria-haspopup"], "menu");
  assert.equal(trigger.props["aria-expanded"], false);
  assert.equal(ui.menuItemsOf(tree).length, 0, "the menu starts closed");
  assert.equal(ui.dialogOf(tree), undefined);

  ui.click(trigger);
  tree = ui.render();
  const anchored = ui.anchoredMenuOf(tree);
  assert.ok(anchored, "the delete menu renders through the shared AnchoredMenu primitive");
  assert.equal(anchored.props.open, true, "the anchored menu is open");
  assert.equal(anchored.props.role, "menu");
  assert.equal(anchored.props.align, "end", "the menu right-aligns to its trash trigger");
  // Direction contract (user-chosen default): the caller passes NO side,
  // so the shared AnchoredMenu default ("bottom") opens the menu below
  // the trigger and flips above only when below-space runs out. A
  // caller-forced side="top" here was the shipped defect this pins
  // against; the rendered geometry is proven by the Electron phase.
  assert.equal(anchored.props.side, undefined, "the menu takes the primitive's default side (below the trigger), never a caller-forced top");
  assert.equal(anchored.props.menuClassName, "context-menu message-delete-menu-popover");
  assert.equal(ui.triggerOf(tree).props["aria-expanded"], true);
  assert.deepEqual(
    ui.menuItemsOf(tree).map(textOf),
    [chat.deleteCurrentVersion, chat.deleteThisTurn, chat.deleteAfterThisTurn],
    "multiple versions offer the current-version scope first",
  );

  ui.click(ui.menuItemsOf(tree)[0]);
  tree = ui.render();
  const dialog = ui.dialogOf(tree);
  assert.ok(dialog, "the revision scope asks for confirmation");
  assert.equal(dialog.props["aria-modal"], "true");
  const dialogText = textOf(dialog);
  assert.match(dialogText, /Delete this version\?/);
  assert.match(dialogText, /adjacent version becomes active/);
  assert.deepEqual(calls, [], "nothing is deleted before confirmation");

  ui.click(ui.dialogButtonOf(tree, chat.cancelDelete));
  tree = ui.render();
  assert.equal(ui.dialogOf(tree), undefined, "cancel closes the confirmation");
  assert.deepEqual(calls, []);

  ui.click(ui.triggerOf(tree));
  tree = ui.render();
  ui.click(ui.menuItemsOf(tree)[0]);
  tree = ui.render();
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await flush();
  tree = ui.render();
  assert.equal(ui.dialogOf(tree), undefined, "the confirmation closes after deleting");
  assert.deepEqual(calls, [["u1", "revision", 2]], "the owning user id and active revision are passed");
});

test("without multiple versions but with later messages there is no current-version item, and the turn scope confirms from the menu", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u2", revisionCount: 1, activeRevision: 1 }, hasAfter: true }, { calls });

  let tree = ui.render();
  const trigger = ui.triggerOf(tree);
  assert.equal(trigger.props["aria-haspopup"], "menu", "two scopes keep the menu trigger semantics");
  assert.equal(trigger.props["aria-expanded"], false);
  ui.click(trigger);
  tree = ui.render();
  assert.deepEqual(
    ui.menuItemsOf(tree).map(textOf),
    [chat.deleteThisTurn, chat.deleteAfterThisTurn],
    "a single version never offers a version-only delete",
  );

  ui.click(ui.menuItemsOf(tree)[0]);
  tree = ui.render();
  const dialog = ui.dialogOf(tree);
  assert.ok(dialog, "the turn scope asks for confirmation before deleting");
  assert.match(textOf(dialog), /Delete this turn\\?/);
  assert.match(textOf(dialog), /Later turns stay/);
  assert.deepEqual(calls, [], "nothing is deleted before confirmation");
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await flush();
  assert.deepEqual(calls, [["u2", "turn"]], "the menu passes the explicit turn scope (all versions, later turns kept)");
});

test("a single-version turn with nothing after it has one scope: the trash opens its confirmation directly, with no menu", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u2", revisionCount: 1, activeRevision: 1 } }, { calls });

  let tree = ui.render();
  const trigger = ui.triggerOf(tree);
  assert.equal(trigger.props.ariaLabel, chat.deleteMessage);
  assert.equal(trigger.props["aria-haspopup"], "dialog", "single-item mode is a plain button opening a dialog, not a menu trigger");
  assert.equal(trigger.props["aria-expanded"], undefined, "no menu semantics in single-item mode");
  assert.equal(trigger.props["aria-controls"], undefined);
  assert.equal(ui.anchoredMenuOf(tree), undefined, "no anchored menu is rendered for one scope");
  assert.equal(ui.menuItemsOf(tree).length, 0);
  assert.equal(ui.dialogOf(tree), undefined);

  ui.click(trigger);
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree), undefined, "clicking the trash still renders no menu");
  assert.equal(ui.menuItemsOf(tree).length, 0);
  const dialog = ui.dialogOf(tree);
  assert.ok(dialog, "the single turn scope opens its confirmation directly");
  assert.match(textOf(dialog), /Delete this turn\\?/);
  assert.match(textOf(dialog), /every version of this turn will be deleted/);
  assert.deepEqual(calls, [], "nothing is deleted before confirmation");

  ui.click(ui.dialogButtonOf(tree, chat.cancelDelete));
  tree = ui.render();
  assert.equal(ui.dialogOf(tree), undefined, "cancel closes the confirmation");
  assert.deepEqual(calls, [], "cancel deletes nothing");

  ui.click(ui.triggerOf(tree));
  tree = ui.render();
  assert.ok(ui.dialogOf(tree), "the confirmation reopens on the confirmed attempt");
  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await flush();
  tree = ui.render();
  assert.equal(ui.dialogOf(tree), undefined, "the confirmation closes after deleting");
  assert.deepEqual(calls, [["u2", "turn"]], "the direct path passes the explicit turn scope, never the legacy omitted scope");
});

test("the after scope from the user menu confirms that the selected question and reply stay", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: { id: "u3" }, hasAfter: true }, { calls });

  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  tree = ui.render();
  ui.click(ui.menuItemsOf(tree)[1]);
  tree = ui.render();
  const dialog = ui.dialogOf(tree);
  assert.ok(dialog, "the after scope asks for confirmation");
  assert.match(textOf(dialog), /This question and its reply stay/);
  assert.deepEqual(calls, []);

  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await flush();
  assert.deepEqual(calls, [["u3", "after"]]);
});

test("arrow keys move between items on the anchored surface, and its close prop dismisses without deleting", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: multiVersionUser, hasAfter: true }, { calls });

  let tree = ui.render();
  ui.click(ui.triggerOf(tree));
  tree = ui.render();
  const anchored = ui.anchoredMenuOf(tree);
  assert.ok(anchored, "the menu surface is mounted through AnchoredMenu");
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

  // Escape, outside press, and scroll repositioning belong to the shared
  // AnchoredMenu primitive (proven rendered by the Electron geometry
  // phase); here its close request must simply close this menu.
  ui.closeMenu(tree);
  tree = ui.render();
  assert.equal(ui.anchoredMenuOf(tree).props.open, false, "the primitive's close request closes the menu");
  assert.equal(ui.menuItemsOf(tree).length, 0, "items unmount with the closed anchored surface, as in the real primitive");
  assert.deepEqual(calls, []);
});

test("the assistant variant skips the menu and confirms the after scope for its owning user", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(
    t,
    { message: { id: "u9", revisionCount: 2, activeRevision: 1 }, variant: "after" },
    { calls },
  );

  let tree = ui.render();
  const trigger = ui.triggerOf(tree);
  assert.equal(trigger.props.ariaLabel, chat.deleteAfterThisTurn);
  assert.equal(trigger.props["aria-haspopup"], "dialog");

  ui.click(trigger);
  tree = ui.render();
  assert.equal(ui.menuItemsOf(tree).length, 0, "no menu opens on the assistant variant");
  assert.ok(ui.dialogOf(tree), "the after confirmation opens directly");
  assert.match(textOf(ui.dialogOf(tree)), /This question and its reply stay/);

  ui.click(ui.dialogButtonOf(tree, chat.confirmDelete));
  await flush();
  assert.deepEqual(calls, [["u9", "after"]], "the scope names the owning top-level user, not the assistant row");
});

test("a disabled (running) delete affordance cannot delete through the menu", async (t) => {
  const calls = [];
  const ui = mountDeleteMenu(t, { message: multiVersionUser, disabled: true }, { calls });

  let tree = ui.render();
  assert.equal(ui.triggerOf(tree).props.disabled, true);
  // A real disabled button never fires click; force the menu open through the
  // handler to prove the items and the delete call are gated regardless.
  ui.click(ui.triggerOf(tree));
  tree = ui.render();
  assert.ok(ui.menuItemsOf(tree).every((item) => item.props.disabled === true));
  ui.click(ui.menuItemsOf(tree)[1]);
  await flush();
  assert.deepEqual(calls, [], "the turn scope is gated while running");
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
/* 3. Rendered runtime: assistant anchor mapping through the real     */
/*    projection and rows (Vite SSR).                                 */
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

test("the assistant toolbar delete-after action anchors to the immediately preceding top-level user", async (t) => {
  const ssr = await transcriptSsr(t);
  const { TranscriptHistory, AssistantTurn, deleteAfterAnchorBefore, hasEntryAfter, entryHasAfter } = await ssr.load(
    "/src/features/chat/transcript/AssistantTurn.tsx",
  );
  const { buildTranscriptEntries } = await ssr.load("/src/lib/assistant-turns.ts");

  const renderHistory = (messages) => {
    const { entries } = buildTranscriptEntries(messages);
    return { html: ssr.render(React.createElement(TranscriptHistory, { entries, isRunning: false })), entries };
  };

  const normal = renderHistory([userMsg("u1"), assistantMsg("a1")]);
  assert.equal(
    normal.html.match(/aria-label="Delete everything after this turn"/g)?.length,
    1,
    "the owning user's assistant turn carries the action once",
  );
  assert.match(normal.html, /aria-label="Delete message"/, "the user row keeps its own trash");

  const partial = renderHistory([assistantMsg("a1")]);
  assert.doesNotMatch(
    partial.html,
    /Delete everything after this turn/,
    "a partial window opening on the turn has no visible owner to anchor to",
  );

  const afterSystem = renderHistory([
    userMsg("u1"),
    { id: "s1", role: "system", content: "A system note", status: "complete", createdAt: "2026-09-24T00:00:00.500Z" },
    assistantMsg("a1"),
  ]);
  assert.doesNotMatch(
    afterSystem.html,
    /Delete everything after this turn/,
    "a system fragment between prompt and reply is never skipped to reach an earlier user",
  );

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
  const protectedTurn = renderHistory([protectedUser, assistantMsg("a1")]);
  assert.doesNotMatch(
    protectedTurn.html,
    /Delete everything after this turn/,
    "a protected collaboration row is not an anchor",
  );

  // The direct component stays anchorless unless the transcript hands it one,
  // which keeps a standalone reply bar free of a guessed delete action.
  const { entries } = buildTranscriptEntries([userMsg("u1"), assistantMsg("a1")]);
  const turnEntry = entries.find((entry) => entry.kind === "assistant-turn");
  assert.doesNotMatch(
    ssr.render(React.createElement(AssistantTurn, { entry: turnEntry, isActive: false })),
    /Delete everything after this turn/,
  );
  assert.match(
    ssr.render(
      React.createElement(AssistantTurn, {
        entry: turnEntry,
        isActive: false,
        deleteAfterAnchor: userMsg("u1"),
      }),
    ),
    /aria-label="Delete everything after this turn"/,
  );

  // The anchor rule itself: immediate ownership, compaction dividers aside.
  const anchorOf = (list, index) => deleteAfterAnchorBefore(list, index)?.id;
  const userEntry = { kind: "message", message: userMsg("u1") };
  const turn = { kind: "assistant-turn", id: "a1", parts: [] };
  assert.equal(anchorOf([userEntry, turn], 1), "u1");
  assert.equal(anchorOf([turn], 0), undefined, "window-leading turn");
  assert.equal(
    anchorOf([userEntry, { kind: "compaction", mark: {} }, turn], 2),
    "u1",
    "a compaction divider does not break ownership",
  );
  assert.equal(
    anchorOf([userEntry, turn, { kind: "compaction", mark: {} }, { ...turn, id: "a2" }], 3),
    undefined,
    "a later fragment after another turn is not re-anchored to the first prompt",
  );
  assert.equal(
    anchorOf([{ kind: "message", message: userMsg("u1", { parentToolCallId: "call-1" }) }, turn], 1),
    undefined,
    "a delegate steering row is not a top-level user",
  );

  // "Anything after this turn" is read off the rendered entry sequence:
  // The turn's own reply entry belongs to this turn, not to "after" it:
  // only an entry beyond that reply counts, compaction dividers aside.
  assert.equal(hasEntryAfter([userEntry, turn], 0), false, "the owning reply alone is not after this turn");
  assert.equal(hasEntryAfter([userEntry, turn], 1), false, "nothing follows the last entry");
  assert.equal(
    hasEntryAfter([userEntry, turn, { kind: "message", message: userMsg("u2") }], 0),
    true,
    "a later user turn after the reply counts",
  );
  assert.equal(
    hasEntryAfter([userEntry, { kind: "message", message: userMsg("u2") }], 0),
    true,
    "a later user entry with no reply between counts",
  );
  assert.equal(
    hasEntryAfter([userEntry, { kind: "compaction", mark: {} }], 0),
    false,
    "a trailing compaction divider alone is not a later message",
  );
  // Same-turn continuations never count as a later turn, however many
  // fragments follow (the host's turn boundary starts at the next
  // independently deletable user row):
  const compactionEntry = { kind: "compaction", mark: {} };
  const systemEntry = { kind: "message", message: { id: "s1", role: "system", content: "note", status: "complete", createdAt: "2026-09-24T00:00:00.500Z" } };
  const nestedEntry = { kind: "message", message: userMsg("n1", { parentToolCallId: "call-1" }) };
  const nestedParentEntry = { kind: "message", message: userMsg("n2", { nestedParentToolCallId: "call-2" }) };
  const steeringEntry = { kind: "message", message: userMsg("st1", { steering: true }) };
  assert.equal(hasEntryAfter([userEntry, turn, compactionEntry, { ...turn, id: "a2" }], 0), false, "a second assistant-turn fragment after a divider is still this turn");
  assert.equal(hasEntryAfter([userEntry, systemEntry, turn], 0), false, "a system row between prompt and reply does not open a later turn");
  assert.equal(hasEntryAfter([userEntry, turn, systemEntry], 0), false, "a trailing system row alone is not a later turn");
  assert.equal(hasEntryAfter([userEntry, turn, nestedEntry], 0), false, "a nested child user row is not an independent turn");
  assert.equal(hasEntryAfter([userEntry, turn, nestedParentEntry], 0), false, "a nested-parent user row is not an independent turn");
  // Steering rows carry no turn ownership in the entry data (by type they
  // are input accepted into an existing turn), so they are not counted as
  // opening a later turn — the predicate does not guess ownership.
  assert.equal(hasEntryAfter([userEntry, turn, steeringEntry], 0), false, "a steering row does not prove a later independent turn");
  assert.equal(
    hasEntryAfter([userEntry, turn, compactionEntry, systemEntry, { kind: "message", message: userMsg("u3") }], 0),
    true,
    "the next independently deletable user row counts after any continuations",
  );
  // Windowed transcript: hasMoreAfter conservatively keeps the
  // everything-after scope only for the last rendered deletable user row.
  assert.equal(entryHasAfter([userEntry, turn], 0, true), true, "hasMoreAfter=true: the last rendered deletable row keeps its after scope");
  assert.equal(entryHasAfter([userEntry, turn], 0, false), false, "hasMoreAfter=false: the last rendered deletable row keeps the local result");
  assert.equal(entryHasAfter([userEntry, turn], 0), false, "hasMoreAfter omitted defaults to the local result");
  assert.equal(entryHasAfter([userEntry, { kind: "message", message: userMsg("u2") }, turn], 0, true), true, "an earlier row with a visible later turn is unchanged by hasMoreAfter");
  assert.equal(entryHasAfter([userEntry, { kind: "message", message: userMsg("u2") }, turn], 0, false), true, "…and stays true without hasMoreAfter");
  // button (one scope: delete this turn), while an earlier turn of the
  // same history, with a later turn after it, keeps menu semantics.
  const twoTurns = renderHistory([userMsg("u1"), assistantMsg("a1"), userMsg("u2"), assistantMsg("a2")]);
  const trashTriggers = twoTurns.html.match(/<button[^>]*aria-label="Delete message"[^>]*>/g) ?? [];
  assert.equal(trashTriggers.length, 2, "both user rows carry a trash");
  assert.match(trashTriggers[0], /aria-haspopup="menu"/, "an earlier turn still has a choice (this turn / everything after)");
  assert.match(trashTriggers[0], /aria-expanded="false"/);
  assert.match(trashTriggers[1], /aria-haspopup="dialog"/, "the last single-version turn goes straight to its confirmation");
  assert.doesNotMatch(trashTriggers[1], /aria-expanded/, "no menu semantics when there is nothing to choose");
  // The tail seam uses the same rule: a history whose last row is followed
  // only by its own reply in the tail still has nothing after that turn,
  // while a tail that opens the next turn restores the menu choice.
  const seamHistory = buildTranscriptEntries([userMsg("u1")]).entries;
  const seamReplyTail = buildTranscriptEntries([userMsg("u1"), assistantMsg("a1")]).entries.find(
    (entry) => entry.kind === "assistant-turn",
  );
  const seamOwnReply = ssr.render(
    React.createElement(TranscriptHistory, { entries: seamHistory, isRunning: false, tailEntry: seamReplyTail }),
  );
  const ownReplyTrigger = seamOwnReply.match(/<button[^>]*aria-label="Delete message"[^>]*>/)?.[0] ?? "";
  assert.match(ownReplyTrigger, /aria-haspopup="dialog"/, "a tail holding only the turn's own reply still leaves one scope");
  assert.doesNotMatch(ownReplyTrigger, /aria-expanded/, "no menu semantics across the seam when nothing follows");
  const seamNextTurnTail = buildTranscriptEntries([userMsg("u2")]).entries[0];
  const seamNextTurn = ssr.render(
    React.createElement(TranscriptHistory, { entries: seamHistory, isRunning: false, tailEntry: seamNextTurnTail }),
  );
  const nextTurnTrigger = seamNextTurn.match(/<button[^>]*aria-label="Delete message"[^>]*>/)?.[0] ?? "";
  assert.match(nextTurnTrigger, /aria-haspopup="menu"/, "a tail opening the next turn brings the choice back");
  assert.match(nextTurnTrigger, /aria-expanded="false"/);
  // Windowed seam: with more messages beyond the rendered window, the
  // last rendered deletable row conservatively keeps menu semantics even
  // though no later turn is visible locally; without the flag the same
  // render stays single-scope.
  const seamWindowed = ssr.render(
    React.createElement(TranscriptHistory, { entries: seamHistory, isRunning: false, tailEntry: seamReplyTail, hasMoreAfter: true }),
  );
  const windowedTrigger = seamWindowed.match(/<button[^>]*aria-label="Delete message"[^>]*>/)?.[0] ?? "";
  assert.match(windowedTrigger, /aria-haspopup="menu"/, "hasMoreAfter=true: an unloaded later turn may exist, so the choice stays");
  assert.match(windowedTrigger, /aria-expanded="false"/);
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
