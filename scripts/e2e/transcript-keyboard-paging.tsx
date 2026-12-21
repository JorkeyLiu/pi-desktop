// Keyboard-paging probe for the transcript scroller.
//
// The transcript itself is production code; only the message history, the
// sibling composer-shaped editor, and the host shell are fixtures. The editor
// sits below the transcript exactly as the docked composer sits below the
// session panes in `ChatSurface`, so a key press while it holds focus reaches
// the transcript's wrap listener only if the app routes it there. Keys are
// delivered by the Electron main process as real `keyDown`/`keyUp` input, so
// Chromium's own keyboard scrolling (or its absence) decides what moves
// unless the transcript handles the key itself.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import type { UiMessage } from "@pi-desktop/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { useBlockingOverlay } from "../../apps/desktop/src/lib/blocking-overlay";

function BlockingOverlayStandIn({ children }: { children: React.ReactNode }) {
  useBlockingOverlay();
  return <div data-probe-overlay="">{children}</div>;
}

type Snapshot = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  jump: boolean;
  activeElement: string;
  editorText: string;
  caretOffset: number | null;
  listScrollTop: number | null;
  siblingScrollTop: number | null;
  selectIndex: number | null;
  overlayKeys: number;
  hiddenKeys: number;
  menuKeys: number;
};

declare global {
  interface Window {
    transcriptKeyboardPagingProbe: {
      mount(): Promise<unknown>;
      read(): Promise<Snapshot>;
      toBottomViaJump(): Promise<Snapshot>;
      focusBodyAtBottom(): Promise<Snapshot>;
      focusEditorAtBottom(): Promise<Snapshot>;
      focusNestedListAtBottom(): Promise<Snapshot>;
      showNestedList(): Promise<Snapshot>;
      focusSiblingAtMid(): Promise<Snapshot>;
      focusSelectAtBottom(): Promise<Snapshot>;
      focusOverlayAtBottom(): Promise<Snapshot>;
      focusHiddenAtBottom(): Promise<Snapshot>;
      focusMenuAtBottom(): Promise<Snapshot>;
      listPoint(): { x: number; y: number };
      gutterPoint(): { x: number; y: number };
    };
  }
}

const createdAt = "2026-09-01T00:00:00Z";
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function frames(count = 2) {
  for (let index = 0; index < count; index++) await frame();
}

const rendererErrors: string[] = [];
addEventListener("error", (event) => rendererErrors.push(String(event.message)));

function prose(index: number): UiMessage {
  return {
    id: `prose-${index}`,
    role: "assistant",
    createdAt,
    status: "complete",
    content:
      `Reading row ${index}. ` +
      "Prose that wraps across the transcript column and makes the scroller overflow. ".repeat(5),
  };
}

type Item = { content: string; status: string };

function todoCard(id: string, items: Item[]): UiMessage {
  const completed = items.filter((item) => item.status === "completed").length;
  const inProgress = items.filter((item) => item.status === "in_progress").length;
  const total = items.length - cancelledCount(items);
  const text = `Checklist updated: ${completed}/${total} completed`;
  return {
    id,
    role: "tool",
    content: "",
    createdAt,
    status: "complete",
    toolName: "TodoWrite",
    toolCallId: id,
    toolArgs: { todos: items },
    toolStatus: "success",
    isError: false,
    toolResult: {
      content: [{ type: "text", text }],
      details: {
        text,
        revision: 1,
        summary: { completed, inProgress, total, cancelled: cancelledCount(items) },
        warnings: [],
        todos: items,
      },
    },
  } as UiMessage;
}

function cancelledCount(items: Item[]): number {
  return items.filter((item) => item.status === "cancelled").length;
}

const LONG_ITEMS: Item[] = Array.from({ length: 25 }, (_, index) => ({
  content: `Checklist item ${index + 1}: keep the row readable while the list scrolls`,
  status: index < 4 ? "completed" : index === 4 ? "in_progress" : "pending",
}));

const messages: UiMessage[] = [
  { id: "start", role: "user", createdAt, status: "complete", content: "Start here." },
  todoCard("call-todo-long", LONG_ITEMS),
  ...Array.from({ length: 36 }, (_, index) => prose(index)),
];

const EDITOR_TEXT = Array.from(
  { length: 40 },
  (_, index) => `draft line ${index + 1} with enough words to wrap in the editor box`,
).join("\n");

const i18n = createInstance();
const i18nReady = i18n.init({
  lng: "en",
  resources: { en: { translation: catalogs.en } },
  interpolation: { escapeValue: false },
});

let mounted = false;

let probeOverlayRoot: ReturnType<typeof createRoot> | null = null;
function setOverlayShown(visible: boolean) {
  if (!probeOverlayRoot) {
    const host = document.createElement("div");
    document.body.append(host);
    probeOverlayRoot = createRoot(host);
  }
  const rootRef = probeOverlayRoot;
  flushSync(() =>
    rootRef.render(
      visible ? (
        <BlockingOverlayStandIn>
          <button
            data-probe-overlay-button=""
            type="button"
            style={{ margin: "0 12px 12px" }}
            onKeyDown={(event) => {
              if (event.key === "PageUp" || event.key === "PageDown") probeKeyCounts.overlay++;
            }}
          >
            blocking overlay surface
          </button>
        </BlockingOverlayStandIn>
      ) : null,
    ),
  );
}

const scroller = () => document.querySelector<HTMLElement>(".thread-scroll");
function requireScroller(): HTMLElement {
  const element = scroller();
  if (!element) throw new Error("the transcript scroller is not mounted");
  return element;
}

const editor = () => document.querySelector<HTMLElement>("[data-probe-editor]");
const nestedList = () => document.querySelector<HTMLElement>(".tool-todo-list");
const siblingScroller = () =>
  document.querySelector<HTMLElement>("[data-probe-sibling]");
const probeSelect = () =>
  document.querySelector<HTMLSelectElement>("[data-probe-select]");
const overlayButton = () =>
  document.querySelector<HTMLElement>("[data-probe-overlay-button]");
const hiddenButton = () =>
  document.querySelector<HTMLElement>("[data-probe-hidden-button]");
const menuItem = () =>
  document.querySelector<HTMLElement>("[data-probe-menu-item]");
const probeKeyCounts = { overlay: 0, hidden: 0, menu: 0 };

async function waitStable() {
  const readPositions = () => {
    const positions = [requireScroller().scrollTop];
    const list = nestedList();
    if (list) positions.push(list.scrollTop);
    return positions.join(",");
  };
  let previous = readPositions();
  let stable = 0;
  const deadline = performance.now() + 3000;
  while (stable < 3) {
    if (performance.now() > deadline) return;
    await frame();
    const current = readPositions();
    stable = current === previous ? stable + 1 : 0;
    previous = current;
  }
}

function describeActive(): string {
  const active = document.activeElement;
  if (!active || active === document.body) return "body";
  if (active === scroller()) return ".thread-scroll";
  if (active === editor()) return ".probe-editor";
  if (active === nestedList()) return ".tool-todo-list";
  return active.tagName.toLowerCase() + "." + String(active.className).split(" ")[0];
}

async function read(): Promise<Snapshot> {
  await waitStable();
  const element = requireScroller();
  const ed = editor();
  const selection = window.getSelection();
  let caretOffset: number | null = null;
  if (ed && selection && selection.anchorNode && ed.contains(selection.anchorNode)) {
    caretOffset = selection.anchorOffset;
  }
  const list = nestedList();
  return {
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    jump: Boolean(document.querySelector(".jump-latest-btn")),
    activeElement: describeActive(),
    editorText: ed?.innerText ?? "",
    caretOffset,
    listScrollTop: list ? list.scrollTop : null,
    siblingScrollTop: siblingScroller()?.scrollTop ?? null,
    selectIndex: probeSelect()?.selectedIndex ?? null,
    overlayKeys: probeKeyCounts.overlay,
    hiddenKeys: probeKeyCounts.hidden,
    menuKeys: probeKeyCounts.menu,
  };
}

/** Pinned bottom, the way a reader who never scrolled up sits there. */
async function pinToBottom() {
  const element = requireScroller();
  element.scrollTop = element.scrollHeight;
  await frames(3);
}

async function mountTranscript() {
  await i18nReady;
  const shell = document.createElement("div");
  shell.id = "probe-shell";
  shell.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(shell);
  const root = createRoot(shell);
  flushSync(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          <ChatTranscript sessionId="paging-fixture" messages={messages} isRunning={false} />
          <div
            data-probe-editor=""
            role="textbox"
            aria-label="Message"
            contentEditable
            suppressContentEditableWarning
            spellCheck={false}
            style={{
              height: 110,
              overflowY: "auto",
              whiteSpace: "pre-wrap",
              margin: 12,
              padding: 8,
              border: "1px solid #888",
            }}
          >
            {EDITOR_TEXT}
          </div>
          <div
            data-probe-sibling=""
            tabIndex={0}
            style={{
              height: 120,
              overflowY: "auto",
              margin: "0 12px 12px",
              border: "1px solid #888",
              padding: 8,
            }}
          >
            {Array.from({ length: 60 }, (_, index) => (
              <div key={index}>sibling row {index + 1}</div>
            ))}
          </div>
          <select data-probe-select="" aria-label="Probe select" style={{ margin: "0 12px 12px" }}>
            {Array.from({ length: 12 }, (_, index) => (
              <option key={index} value={String(index)}>
                option {index + 1}
              </option>
            ))}
          </select>
          <div aria-hidden="true" style={{ display: "contents" }}>
            <button
              data-probe-hidden-button=""
              type="button"
              style={{ margin: "0 12px 12px" }}
              onKeyDown={(event) => {
                if (event.key === "PageUp" || event.key === "PageDown") probeKeyCounts.hidden++;
              }}
            >
              aria-hidden surface
            </button>
          </div>
        </div>
      </I18nextProvider>,
    ),
  );
  const firstFrameDeadline = performance.now() + 6000;
  while (!scroller() && performance.now() < firstFrameDeadline) await frame();
  if (!scroller()) {
    throw new Error(
      "the transcript scroller is not mounted; shell=" +
        shell.innerHTML.slice(0, 400) +
        "; errors=" +
        rendererErrors.join(" | "),
    );
  }
  const deadline = performance.now() + 10000;
  while (document.querySelector('[data-transcript-settling="true"]')) {
    if (performance.now() > deadline) throw new Error("the transcript never settled");
    await frame();
  }
  await frames(4);
  // A reader expands the long checklist so its inner list is a real nested
  // scroll surface (the chained owner) for the isolation check below.
  for (let pass = 0; pass < 2; pass++) {
    const collapsed = [
      ...document.querySelectorAll<HTMLElement>('.tool-row-header[aria-expanded="false"]'),
    ];
    if (collapsed.length === 0) break;
    for (const header of collapsed) header.click();
    await frames(3);
  }
  await pinToBottom();
  const element = requireScroller();
  return {
    mounted: true,
    outer: {
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    },
    errors: rendererErrors,
  };
}

window.transcriptKeyboardPagingProbe = {
  async mount() {
    if (mounted) return { mounted: true };
    const result = await mountTranscript();
    mounted = true;
    return result;
  },

  read,

  async toBottomViaJump() {
    const jump = document.querySelector<HTMLElement>(".jump-latest-btn");
    if (jump) {
      jump.click();
      await frames(6);
    } else {
      await pinToBottom();
    }
    return read();
  },

  async focusBodyAtBottom() {
    await pinToBottom();
    const active = document.activeElement as HTMLElement | null;
    active?.blur();
    await frames(2);
    return read();
  },

  async focusEditorAtBottom() {
    await pinToBottom();
    const ed = editor();
    if (!ed) throw new Error("the probe editor is not rendered");
    ed.focus();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(ed);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    await frames(2);
    return read();
  },

  async focusNestedListAtBottom() {
    await pinToBottom();
    const list = nestedList();
    if (!list) throw new Error("the nested checklist is not rendered");
    // The production list carries no tabindex; the probe makes it the focus
    // target so one real key press can be attributed inside the chained
    // owner, exactly where a future focusable row would put it.
    list.tabIndex = 0;
    list.scrollTop = 0;
    list.focus();
    await frames(2);
    return read();
  },

  async showNestedList() {
    const element = requireScroller();
    const list = nestedList();
    if (!list) throw new Error("the nested checklist is not rendered");
    list.scrollTop = Math.min(200, Math.max(0, list.scrollHeight - list.clientHeight));
    const outerRect = element.getBoundingClientRect();
    const rect = list.getBoundingClientRect();
    element.scrollTop += rect.top - (outerRect.top + 200);
    await frames(3);
    return read();
  },

  async focusSiblingAtMid() {
    await pinToBottom();
    const sib = siblingScroller();
    if (!sib) throw new Error("the sibling scroller is not rendered");
    sib.focus();
    sib.scrollTop = Math.max(0, Math.floor((sib.scrollHeight - sib.clientHeight) / 2));
    await frames(2);
    return read();
  },

  async focusSelectAtBottom() {
    await pinToBottom();
    const sel = probeSelect();
    if (!sel) throw new Error("the probe select is not rendered");
    sel.focus();
    await frames(2);
    return read();
  },

  async focusOverlayAtBottom() {
    setOverlayShown(true);
    await pinToBottom();
    const btn = overlayButton();
    if (!btn) throw new Error("the overlay button is not rendered");
    btn.focus();
    await frames(2);
    return read();
  },

  async focusHiddenAtBottom() {
    setOverlayShown(false);
    await pinToBottom();
    const btn = hiddenButton();
    if (!btn) throw new Error("the hidden button is not rendered");
    btn.focus();
    await frames(2);
    return read();
  },

  async focusMenuAtBottom() {
    await pinToBottom();
    setOverlayShown(false);
    const wrap = document.querySelector<HTMLElement>(".thread-wrap");
    if (!wrap) throw new Error("the transcript wrap is not rendered");
    let menuEl = wrap.querySelector<HTMLElement>("[data-probe-menu]");
    if (!menuEl) {
      menuEl = document.createElement("div");
      menuEl.setAttribute("role", "menu");
      menuEl.setAttribute("data-probe-menu", "");
      menuEl.style.cssText = "position:absolute;top:8px;right:8px;z-index:50";
      const item = document.createElement("button");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.setAttribute("data-probe-menu-item", "");
      item.textContent = "probe menu item";
      item.addEventListener("keydown", (event) => {
        if (event.key === "PageUp" || event.key === "PageDown") probeKeyCounts.menu++;
      });
      menuEl.append(item);
      wrap.append(menuEl);
    }
    const item = menuEl.querySelector<HTMLElement>("[data-probe-menu-item]");
    if (!item) throw new Error("the probe menu item is not rendered");
    item.focus();
    await frames(2);
    return read();
  },

  gutterPoint() {
    const rect = requireScroller().getBoundingClientRect();
    return { x: Math.round(rect.left + 6), y: Math.round(rect.top + 60) };
  },

  listPoint() {
    const list = nestedList();
    if (!list) throw new Error("the nested checklist is not rendered");
    const rect = list.getBoundingClientRect();
    return {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + Math.min(rect.height - 10, 40)),
    };
  },
};
