// Real touch probe for chained nested-scroller handoff (audit F2).
//
// The production ChatTranscript, useTranscriptScroll hook and stylesheet are
// the app's own code; only the message history is a fixture (not a provider
// run). Touch drags are real Electron touch input delivered by the main
// process (see transcript-touch-chain-main.cjs), never DOM events. The long
// checklist card is the last row, so at the pinned bottom it is in view and
// its inner scroll offset can be set without moving the outer scroller.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import type { UiMessage } from "@pi-desktop/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";

type Snapshot = {
  outer: { scrollTop: number; scrollHeight: number; clientHeight: number };
  distanceFromBottom: number;
  jump: boolean;
  scrollers: number;
  longCard: { scrollTop: number; scrollHeight: number; clientHeight: number } | null;
  errors: string[];
};

declare global {
  interface Window {
    transcriptTouchChainProbe: {
      mount(): Promise<Snapshot>;
      read(): Promise<Snapshot>;
      setCardScrollTop(top: number): number;
      setPaneVisible(visible: boolean): Promise<Snapshot>;
      cardPoint(): { x: number; y: number };
      jumpPoint(): { x: number; y: number } | null;
      unmount(): Snapshot;
    };
  }
}

const createdAt = "2026-09-01T00:00:00Z";
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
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
      "Prose that wraps across the transcript column and makes the scroller overflow. ".repeat(4),
  };
}

type Item = { content: string; status: string };

function todoCard(id: string, items: Item[]): UiMessage {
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
      content: [{ type: "text", text: items.map((item) => item.content).join("\n") }],
      details: {
        text: `Checklist updated`,
        revision: 1,
        summary: { completed: 4, total: items.length, cancelled: 0, inProgress: 1 },
        warnings: [],
        todos: items,
      },
    },
  } as UiMessage;
}

const LONG_ITEMS: Item[] = Array.from({ length: 25 }, (_, index) => ({
  content: `Checklist item ${index + 1}: keep the row readable while the list scrolls`,
  status: index < 4 ? "completed" : index === 4 ? "in_progress" : "pending",
}));

const messages: UiMessage[] = [
  ...Array.from({ length: 12 }, (_, index) => prose(index)),
  todoCard("call-todo-long", LONG_ITEMS),
];
let root: ReturnType<typeof createRoot> | null = null;
let shell: HTMLElement | null = null;
let paneVisible = true;

const i18n = createInstance();
const i18nReady = i18n.init({
  lng: "en",
  resources: { en: { translation: catalogs.en } },
  interpolation: { escapeValue: false },
});

const scroller = () => document.querySelector<HTMLElement>(".thread-scroll");
function requireScroller(): HTMLElement {
  const element = scroller();
  if (!element) throw new Error("the transcript scroller is not mounted");
  return element;
}

function longCard(): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestRows = 0;
  for (const list of document.querySelectorAll<HTMLElement>(".tool-todo-list")) {
    const rows = list.querySelectorAll(".tool-todo-row").length;
    if (rows > bestRows) {
      best = list;
      bestRows = rows;
    }
  }
  return best;
}

function snapshot(): Snapshot {
  const element = requireScroller();
  const card = longCard();
  return {
    outer: {
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    },
    distanceFromBottom: element.scrollHeight - element.clientHeight - element.scrollTop,
    jump: Boolean(document.querySelector(".jump-latest-btn")),
    scrollers: document.querySelectorAll(".thread-scroll").length,
    longCard: card
      ? { scrollTop: card.scrollTop, scrollHeight: card.scrollHeight, clientHeight: card.clientHeight }
      : null,
    errors: [...rendererErrors],
  };
}

async function waitStable() {
  const positions = () => [requireScroller().scrollTop, longCard()?.scrollTop ?? -1].join(",");
  let previous = positions();
  let stable = 0;
  const deadline = performance.now() + 3000;
  while (stable < 3) {
    if (performance.now() > deadline) return;
    await frame();
    const current = positions();
    stable = current === previous ? stable + 1 : 0;
    previous = current;
  }
}

async function expandToolRows() {
  for (let pass = 0; pass < 2; pass++) {
    const collapsed = [
      ...document.querySelectorAll<HTMLElement>('.tool-row-header[aria-expanded="false"]'),
    ];
    if (collapsed.length === 0) break;
    for (const header of collapsed) header.click();
    await frame();
    await frame();
  }
}

window.transcriptTouchChainProbe = {
  async mount() {
    await i18nReady;
    shell = document.createElement("div");
    shell.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
    document.body.append(shell);
    root = createRoot(shell);
    flushSync(() =>
      root!.render(
        <I18nextProvider i18n={i18n}>
          <ChatTranscript sessionId="touch-chain-fixture" messages={messages} isRunning paneVisible={paneVisible} />
        </I18nextProvider>,
      ),
    );
    const deadline = performance.now() + 10000;
    while (document.querySelector('[data-transcript-settling="true"]')) {
      if (performance.now() > deadline) throw new Error("the transcript never settled");
      await frame();
    }
    await expandToolRows();
    await waitStable();
    return snapshot();
  },

  async read() {
    await waitStable();
    return snapshot();
  },

  // Retained-pane hide/reveal mid-gesture (auditor Q3): flips `paneVisible`
  // exactly like a SessionPane switch, and carries the same hidden-wrapper
  // state production paints on `.session-pane[data-visible="false"]`
  // (inert, visibility/content-visibility hidden, pointer-events none) so a
  // finger lifted while hidden never reaches the wrap — its touchend is
  // missed, not synthesised. No DOM touchend is fabricated by the probe.
  async setPaneVisible(visible: boolean) {
    paneVisible = visible;
    if (shell) {
      shell.style.visibility = visible ? "" : "hidden";
      shell.style.contentVisibility = visible ? "" : "hidden";
      shell.style.pointerEvents = visible ? "" : "none";
      (shell as HTMLElement & { inert: boolean }).inert = !visible;
    }
    flushSync(() =>
      root!.render(
        <I18nextProvider i18n={i18n}>
          <ChatTranscript sessionId="touch-chain-fixture" messages={messages} isRunning paneVisible={paneVisible} />
        </I18nextProvider>,
      ),
    );
    await frame();
    await frame();
    if (!visible) await frame();
    return snapshot();
  },
  setCardScrollTop(top: number) {
    const card = longCard();
    if (!card) throw new Error("the long checklist card is not rendered");
    card.scrollTop = top;
    return card.scrollTop;
  },

  cardPoint() {
    const card = longCard();
    if (!card) throw new Error("the long checklist card is not rendered");
    const rect = card.getBoundingClientRect();
    return {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + Math.min(rect.height - 10, 60)),
    };
  },

  jumpPoint() {
    const button = document.querySelector<HTMLElement>(".jump-latest-btn");
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    return {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    };
  },

  unmount() {
    if (root) flushSync(() => root!.unmount());
    root = null;
    shell?.remove();
    shell = null;
    return {
      outer: { scrollTop: 0, scrollHeight: 0, clientHeight: 0 },
      distanceFromBottom: 0,
      jump: false,
      scrollers: 0,
      longCard: null,
      errors: [...rendererErrors],
    };
  },
};
