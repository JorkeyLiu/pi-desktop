// Real React/Chromium probe for E2E-CONVERSATION-upward-gesture-pauses-follow.
//
// The production ChatTranscript, useTranscriptScroll hook, scroll ownership
// attribution and the app stylesheet are the app's own code built from this
// checkout. Only the message history is a fixture, and stream growth is
// injected by re-rendering with appended messages — this is NOT a full
// provider E2E. Wheel and jump-button input are delivered by the Electron
// main process as real input events (see transcript-scroll-race-main.cjs).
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
    transcriptScrollRaceProbe: {
      mount(): Promise<Snapshot>;
      append(count: number): Snapshot;
      queueAppend(count: number): Snapshot;
      read(): Promise<Snapshot>;
      anchorAtCenter(): Promise<unknown>;
      anchorRect(id: string): Promise<unknown>;
      pastGestureWindow(): Promise<number>;
      placeLongCard(): Promise<unknown>;
      longCardPoint(): { x: number; y: number };
      gutterPoint(): { x: number; y: number };
      nestedDiagnostics(point: { x: number; y: number }): unknown;
      jumpPoint(): { x: number; y: number } | null;
      unmount(): Snapshot;
      remount(): Promise<Snapshot>;
      armRaceControl(): unknown;
      raceState(): unknown;
      flushRafGate(): number;
      releaseHeldScroll(): unknown;
      restoreRaceControl(): void;
    };
  }
}


// The hook's ResizeObserver follow path is gated the same way as its rAF
// follow frame: while the race gate is armed, observer callbacks are held
// and delivered by flushRafGate (or on restore), so no follow entry can run
// between the wheel and the flushed frame. Installed before first mount so
// the hook captures this class; pass-through while the gate is not armed.
const RealResizeObserver = window.ResizeObserver;
let roGateArmed = false;
let pendingRoDeliveries: Array<() => void> = [];
class GatedResizeObserver extends RealResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    super((entries, observer) => {
      if (roGateArmed) pendingRoDeliveries.push(() => callback(entries, observer));
      else callback(entries, observer);
    });
  }
}
window.ResizeObserver = GatedResizeObserver as typeof ResizeObserver;
const createdAt = "2026-09-01T00:00:00Z";
const realRAF = window.requestAnimationFrame.bind(window);
const realCAF = window.cancelAnimationFrame.bind(window);
const realNow = performance.now.bind(performance);
const frame = () => new Promise<void>((resolve) => realRAF(() => resolve()));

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
  const completed = items.filter((item) => item.status === "completed").length;
  const cancelled = items.filter((item) => item.status === "cancelled").length;
  const inProgress = items.filter((item) => item.status === "in_progress").length;
  const total = items.length - cancelled;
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
        summary: { completed, inProgress, total, cancelled },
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

let messages: UiMessage[] = [
  { id: "start", role: "user", createdAt, status: "complete", content: "Start here." },
  todoCard("call-todo-long", LONG_ITEMS),
  ...Array.from({ length: 16 }, (_, index) => prose(index)),
  ...Array.from({ length: 8 }, (_, index) => prose(100 + index)),
];
let nextProse = 200;
let root: ReturnType<typeof createRoot> | null = null;
let shell: HTMLElement | null = null;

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

function renderTranscript() {
  flushSync(() =>
    root!.render(
      <I18nextProvider i18n={i18n}>
        <ChatTranscript sessionId="scroll-race-fixture" messages={messages} isRunning />
      </I18nextProvider>,
    ),
  );
}

/** Wait until no scroll position changes for three consecutive frames (bounded). */
async function waitStable() {
  const readPositions = () =>
    [requireScroller().scrollTop, longCard()?.scrollTop ?? -1].join(",");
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

async function read(): Promise<Snapshot> {
  await waitStable();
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
      ? {
          scrollTop: card.scrollTop,
          scrollHeight: card.scrollHeight,
          clientHeight: card.clientHeight,
        }
      : null,
    errors: [...rendererErrors],
  };
}

function rowById(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-minimap-id="${id}"]`);
}

function anchorInfo(element: HTMLElement) {
  const scrollerRect = requireScroller().getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  return {
    id: element.getAttribute("data-minimap-id"),
    top: rect.top,
    bottom: rect.bottom,
    viewportTop: scrollerRect.top,
    viewportBottom: scrollerRect.bottom,
    visible: rect.bottom > scrollerRect.top && rect.top < scrollerRect.bottom,
  };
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

async function mountTranscript(): Promise<Snapshot> {
  await i18nReady;
  shell = document.createElement("div");
  shell.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(shell);
  root = createRoot(shell);
  renderTranscript();
  const deadline = performance.now() + 10000;
  while (document.querySelector('[data-transcript-settling="true"]')) {
    if (performance.now() > deadline) throw new Error("the transcript never settled");
    await frame();
  }
  await expandToolRows();
  return read();
}

function append(count: number): Snapshot {
  for (let index = 0; index < count; index++) messages = [...messages, prose(nextProse++)];
  renderTranscript();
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
      ? {
          scrollTop: card.scrollTop,
          scrollHeight: card.scrollHeight,
          clientHeight: card.clientHeight,
        }
      : null,
    errors: [...rendererErrors],
  };
}

// ── Controlled delivery for the race steps (fixture-only, always restored) ──
// The rAF gate holds the hook's queued follow frame; the scroll hold stops
// native scroll events from reaching the hook after the real wheel has
// already moved the scroller; the clock advance ages the gesture stamp past
// the 200 ms window before the held event is delivered. The fixture's own
// frame waits always use the captured real rAF above, and restoreRaceControl
// puts every global back.
type GatedFrame = { id: number; callback: FrameRequestCallback };
let gatedFrames: GatedFrame[] | null = null;
let nextGatedId = 1_000_000;
let clockOffsetMs = 0;
let scrollHold: { heldCount: number; listener: (event: Event) => void } | null = null;

function raceState() {
  const element = requireScroller();
  return {
    heldCount: scrollHold?.heldCount ?? 0,
    queuedFrames: gatedFrames?.length ?? 0,
    pendingRo: pendingRoDeliveries.length,
    jump: Boolean(document.querySelector(".jump-latest-btn")),
    distanceFromBottom: element.scrollHeight - element.clientHeight - element.scrollTop,
    scrollTop: element.scrollTop,
  };
}

function armRaceControl() {
  if (gatedFrames || scrollHold) restoreRaceControl();
  roGateArmed = true;
  gatedFrames = [];
  window.requestAnimationFrame = (callback) => {
    const id = nextGatedId++;
    gatedFrames?.push({ id, callback });
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    gatedFrames = gatedFrames?.filter((entry) => entry.id !== id) ?? gatedFrames;
  };
  performance.now = () => realNow() + clockOffsetMs;
  const listener = (event: Event) => {
    if (event.target === scroller()) {
      event.stopPropagation();
      if (scrollHold) scrollHold.heldCount += 1;
    }
  };
  scrollHold = { heldCount: 0, listener };
  window.addEventListener("scroll", listener, { capture: true });
  return raceState();
}

function flushRafGate() {
  // Held ResizeObserver deliveries run first (they precede paint in a real
  // frame), then the gated rAF callbacks — including any the observer
  // deliveries queue.
  const deliveries = pendingRoDeliveries;
  pendingRoDeliveries = [];
  for (const deliver of deliveries) deliver();
  const frames = gatedFrames ?? [];
  if (gatedFrames) gatedFrames = [];
  for (const entry of frames) entry.callback(realNow());
  return frames.length;
}

/** Deliver the held scroll event after the gesture window has passed. */
function releaseHeldScroll() {
  const element = requireScroller();
  clockOffsetMs = 350;
  element.dispatchEvent(new Event("scroll"));
  clockOffsetMs = 0;
  return raceState();
}

function restoreRaceControl() {
  window.requestAnimationFrame = realRAF;
  window.cancelAnimationFrame = realCAF;
  performance.now = realNow;
  clockOffsetMs = 0;
  if (scrollHold) {
    window.removeEventListener("scroll", scrollHold.listener, { capture: true });
    scrollHold = null;
  }
  gatedFrames = null;
  roGateArmed = false;
  const pending = pendingRoDeliveries;
  pendingRoDeliveries = [];
  for (const deliver of pending) deliver();
}

window.transcriptScrollRaceProbe = {
  mount: mountTranscript,

  // Stream growth injected at the page: a real React commit of appended
  // messages (not a provider). Returns synchronously after the layout-phase
  // follow scheduling, without awaiting the queued follow frame.
  append,
  queueAppend: append,

  read,

  async anchorAtCenter() {
    await waitStable();
    const scrollerRect = requireScroller().getBoundingClientRect();
    const center = (scrollerRect.top + scrollerRect.bottom) / 2;
    let best: HTMLElement | null = null;
    let bestDistance = Infinity;
    for (const rowEl of document.querySelectorAll<HTMLElement>("[data-minimap-id]")) {
      const rect = rowEl.getBoundingClientRect();
      if (rect.bottom <= scrollerRect.top || rect.top >= scrollerRect.bottom) continue;
      const distance = Math.abs((rect.top + rect.bottom) / 2 - center);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = rowEl;
      }
    }
    if (!best) throw new Error("no mounted row intersects the viewport");
    return anchorInfo(best);
  },

  async anchorRect(id: string) {
    await waitStable();
    const element = rowById(id);
    if (!element) return { id, visible: false, mounted: false };
    return { ...anchorInfo(element), mounted: true };
  },

  /** Bounded rAF wait until the 200 ms gesture window has unambiguously passed. */
  async pastGestureWindow() {
    const until = performance.now() + 300;
    const deadline = performance.now() + 3000;
    while (performance.now() < until) {
      if (performance.now() > deadline) throw new Error("gesture-window wait exceeded its bound");
      await frame();
    }
    return performance.now();
  },
  armRaceControl,
  raceState,
  flushRafGate,
  releaseHeldScroll,
  restoreRaceControl,

  async placeLongCard() {
    const element = requireScroller();
    const card = longCard();
    if (!card) throw new Error("the long checklist card is not rendered");
    card.scrollTop = 200;
    const outerRect = element.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    element.scrollTop += rect.top - (outerRect.top + 200);
    await frame();
    await frame();
    await frame();
    return { outerScrollTop: element.scrollTop, innerScrollTop: card.scrollTop };
  },

  longCardPoint() {
    const card = longCard();
    if (!card) throw new Error("the long checklist card is not rendered");
    const rect = card.getBoundingClientRect();
    return {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + Math.min(rect.height - 10, 40)),
    };
  },

  /** Where a wheel at this point would actually land, and what contains it. */
  nestedDiagnostics(point: { x: number; y: number }) {
    const element = requireScroller();
    const card = longCard();
    const hit = document.elementFromPoint(point.x, point.y);
    const chain: string[] = [];
    let node: HTMLElement | null = hit instanceof HTMLElement ? hit : null;
    while (node && chain.length < 8) {
      chain.push(
        `${node.tagName.toLowerCase()}.${String(node.className).slice(0, 48)} owner=${node.getAttribute("data-scroll-owner") ?? ""}`,
      );
      node = node.parentElement;
    }
    const rectOf = (el: HTMLElement | null) => {
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
    };
    return {
      point,
      hitInsideCard: hit !== null && card !== null && card.contains(hit),
      hitIsCard: hit === card,
      chain,
      cardRect: rectOf(card),
      scrollerRect: rectOf(element),
      outerScrollTop: element.scrollTop,
      distanceFromBottom: element.scrollHeight - element.clientHeight - element.scrollTop,
      cardScrollTop: card?.scrollTop ?? null,
      jump: Boolean(document.querySelector(".jump-latest-btn")),
    };
  },

  gutterPoint() {
    const rect = requireScroller().getBoundingClientRect();
    return { x: Math.round(rect.left + 6), y: Math.round(rect.top + 60) };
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
      scrollers: document.querySelectorAll(".thread-scroll").length,
      longCard: null,
      errors: [...rendererErrors],
    };
  },

  async remount() {
    return mountTranscript();
  },
};
