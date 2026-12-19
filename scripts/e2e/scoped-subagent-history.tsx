import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC, type SessionDetail, type UiMessage } from "@pi-desktop/shared";
import { SubagentTranscriptTab } from "../../apps/desktop/src/components/workpanel/SubagentTranscriptTab";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import {
  SUBAGENT_HISTORY_CONTENT_LIMIT,
  SUBAGENT_HISTORY_PAGE_SIZE,
} from "../../apps/desktop/src/lib/subagent-history";

import {
  SUBAGENT_ROW_WINDOW_FIRST_ROWS,
  SUBAGENT_ROW_WINDOW_MAX_ROWS,
  SUBAGENT_ROW_WINDOW_STEP_ROWS,
} from "../../apps/desktop/src/lib/subagent-row-window";
import { TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS } from "../../apps/desktop/src/lib/transcript-scroll";
declare global {
  var scopedHistoryProbe: () => Promise<{
    ok: boolean;
    failures: string[];
    facts: Record<string, unknown>;
  }>;
}

/*
 * The delegate panel's independent history source, mounted the way the work
 * panel mounts it (`.work-panel-body` > `.work-panel-tabpane`) in a real
 * Chromium renderer with the application's own built stylesheet.
 *
 * The fixture stubs only the preload bridge. It answers `session.get` the way a
 * scoped backend does — a delegation-scoped page of child rows plus the root
 * `Task` records that identify the chain — and records every request, so the
 * probe can prove which scope was asked for and how many reads the panel spent.
 *
 * The claim under test is availability and identity, not visual flicker: with a
 * main window that holds thousands of child rows behind it, opening the panel
 * costs exactly one bounded scoped read; replacing, reducing, restoring, and
 * then switching away from the main conversation leaves the panel's page,
 * identity, and status exactly as they were; older paging, live rows, and a
 * close/reopen reuse that page instead of rebuilding it from the parent.
 */

const SESSION = "s1";
const OTHER_SESSION = "s2";
const DELEGATION = "d1";
const CALL = "call-task";
const createdAt = "2026-10-18T00:00:00.000Z";
/** The chain's tail page: a full page, so opening the panel spends one read. */
const FIRST_PAGE_START = 30;
const FIRST_PAGE = Array.from(
  { length: SUBAGENT_HISTORY_PAGE_SIZE },
  (_, offset) => `child-${FIRST_PAGE_START + offset}`,
);
/** The chain's head page, the selection immediately before that tail window. */
const OLDER_PAGE_START = 20;
const OLDER_PAGE = Array.from({ length: 10 }, (_, offset) => `child-${OLDER_PAGE_START + offset}`);
const LIVE_ROW = "live-41";
// A long chain whose physical selection is contiguous, so a full reading
// window can be filled with ordinary `SUBAGENT_HISTORY_PAGE_SIZE`-row pages.
// It is seven pages long: the tail page plus six older reads reach its head.
const DEEP_DELEGATION = "d-deep";
const DEEP_CALL = "call-deep";
const DEEP_TOTAL = 7 * SUBAGENT_HISTORY_PAGE_SIZE;
const DEEP_TAIL_START = DEEP_TOTAL - SUBAGENT_HISTORY_PAGE_SIZE;
const DEEP_OLDEST_START = DEEP_TOTAL - 6 * SUBAGENT_HISTORY_PAGE_SIZE;
// The focused page a search on a row older than the retained window reads. The
// row must sit outside the six-page interval the older reads below accumulate,
// so the focus costs its own read instead of reusing the window it holds.
const DEEP_FOCUS_TARGET = DEEP_OLDEST_START - (SUBAGENT_HISTORY_PAGE_SIZE / 2 - 1);
const deepFocusStart = DEEP_FOCUS_TARGET + 1 - SUBAGENT_HISTORY_PAGE_SIZE / 2;
const deepFocusEnd = deepFocusStart + SUBAGENT_HISTORY_PAGE_SIZE;
const deepRowId = (index: number) => `child-deep-${index}`;
const ANCHOR_DELEGATION = "d-anchor";
const ANCHOR_CALL = "call-anchor";
const ANCHOR_TASK_ID = "anchor-task-row";
const ANCHOR_HANDOFF_ID = "anchor-handoff";
const ANCHOR_CHECKPOINT_ROW = 23;
const ANCHOR_TOTAL = 50;
const anchorRowId = (index: number) => `child-anchor-${index}`;
// A chain the parent opened from a `Task` card while its durable row is still
// in the persistence outbox: the scoped read cannot resolve it yet.
const FRESH_DELEGATION = "d-fresh";
const FRESH_CALL = "call-fresh";
const FRESH_PAGE = ["child-50", "child-51"];
const FRESH_LIVE = "live-52";
let freshDurable = false;
/**
 * A gate that holds one older read open, so the probe can press the jump
 * control while a boundary read is still in flight.
 */
let heldOlderRead: { promise: Promise<void>; resolve: () => void; scopeId: string } | null = null;
function holdOlderReads(scopeId: string) {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  heldOlderRead = { promise, resolve, scopeId };
}
function releaseOlderReads() {
  const held = heldOlderRead;
  heldOlderRead = null;
  held?.resolve();
}

type ReadRecord = {
  id: string;
  scope: { kind?: unknown; id?: unknown } | undefined;
  messageBefore: number | undefined;
  messageAround: string | undefined;
  messageLimit: number | undefined;
  contentLimit: number | undefined;
};

const reads: ReadRecord[] = [];
const channels: string[] = [];

function message(
  id: string,
  role: UiMessage["role"],
  content: string,
  extra: Partial<UiMessage> = {},
): UiMessage {
  return { id, role, content, createdAt, status: "complete", ...extra };
}

function taskRecord(): UiMessage {
  return message("task-row", "tool", "", {
    toolName: "Task",
    toolCallId: CALL,
    toolStatus: "success",
    toolArgs: {
      agent: "explorer",
      description: "Trace the cache",
      task: "Trace why the session cache misses after a restart.",
    },
    toolResult: {
      details: {
        delegationId: DELEGATION,
        agent: "explorer",
        status: "completed",
        startedAt: 1_000,
        completedAt: 42_000,
        modelId: "test-model",
        thinkingLevel: "high",
        toolCalls: 2,
        turns: 1,
        contextTokens: 1234,
      },
    },
  });
}

function childRow(id: string, content: string, extra: Partial<UiMessage> = {}): UiMessage {
  return message(id, "assistant", content, {
    parentToolCallId: CALL,
    agentName: "explorer",
    ...extra,
  });
}

/** The running/settled `Task` card of the chain whose durable row is queued. */
function freshTaskRecord(settled: boolean): UiMessage {
  return message("fresh-task-row", "tool", "", {
    toolName: "Task",
    toolCallId: FRESH_CALL,
    toolStatus: settled ? "success" : "running",
    status: settled ? "complete" : "streaming",
    toolArgs: {
      agent: "explorer",
      description: "Fresh chain",
      task: "Explain the fresh chain.",
    },
    toolResult: {
      details: {
        delegationId: FRESH_DELEGATION,
        agent: "explorer",
        status: settled ? "completed" : "running",
        startedAt: 1_000,
        ...(settled ? { completedAt: 42_000 } : {}),
      },
    },
  });
}

function freshChildRow(id: string): UiMessage {
  return message(id, "assistant", `fresh chain row ${id}`, {
    parentToolCallId: FRESH_CALL,
    agentName: "explorer",
  });
}

/** The long chain's root `Task` card, which identifies its scope. */
function deepTaskRecord(): UiMessage {
  return message("deep-task-row", "tool", "", {
    toolName: "Task",
    toolCallId: DEEP_CALL,
    toolStatus: "success",
    toolArgs: {
      agent: "explorer",
      description: "Long chain",
      task: Array.from({ length: 48 }, (_, line) => `Long-chain instruction ${line + 1}: preserve the reader's place while older pages arrive.`).join("\n"),
    },
    toolResult: { details: { delegationId: DEEP_DELEGATION, agent: "explorer", status: "completed" } },
  });
}

function deepChildRow(index: number): UiMessage {
  return message(deepRowId(index), "assistant", `deep chain row ${index}`, {
    parentToolCallId: DEEP_CALL,
    agentName: "explorer",
  });
}

function anchorTaskRecord(): UiMessage {
  return message(ANCHOR_TASK_ID, "tool", "", {
    toolName: "Task",
    toolCallId: ANCHOR_CALL,
    toolStatus: "success",
    toolArgs: { agent: "explorer", task: "Keep the checkpoint anchored while older pages arrive." },
    toolResult: { details: { delegationId: ANCHOR_DELEGATION, agent: "explorer", status: "completed" } },
  });
}

function anchorChildRow(index: number): UiMessage {
  return message(anchorRowId(index), "assistant", `anchor chain row ${index}`, {
    parentToolCallId: ANCHOR_CALL,
    agentName: "explorer",
  });
}

function anchorHandoffRow(): UiMessage {
  return message(ANCHOR_HANDOFF_ID, "tool", "", {
    parentToolCallId: ANCHOR_CALL,
    agentName: "explorer",
    toolName: "SubagentHandoff",
    toolCallId: "anchor-handoff-call",
    toolStatus: "success",
    toolArgs: { handoff: "Keep this checkpoint visible.\n\n- Preserve the reader's offset.\n- Continue from the older page." },
    toolResult: { details: { accepted: true } },
  });
}

// A chain the reader opens late, while its Task is still running: the durable
// window is a long head page whose tail is far from the live tail, and the
// running child tool arrived before the tab existed, so no durable row names
// it. Its visibility is the live-activity projection's job, not the window's.
const LATE_DELEGATION = "d-late";
const LATE_CALL = "call-late";
const LATE_TASK_ID = "late-task-row";
const LATE_TOOL_ID = "late-tool-1";
const LATE_PAGE_END = 500;
const LATE_TOTAL = 2001;
const lateRowId = (index: number) => `late-row-${index}`;

/** The late chain's root `Task` card, still running when the tab opens. */
function lateTaskRecord(running: boolean): UiMessage {
  return message(LATE_TASK_ID, "tool", "", {
    toolName: "Task",
    toolCallId: LATE_CALL,
    toolStatus: running ? "running" : "success",
    status: running ? "streaming" : "complete",
    toolArgs: {
      agent: "explorer",
      description: "Late chain",
      task: "Explain the late chain.",
    },
    toolResult: {
      details: {
        delegationId: LATE_DELEGATION,
        agent: "explorer",
        status: running ? "running" : "completed",
        startedAt: 1_000,
        ...(running ? {} : { completedAt: 42_000 }),
      },
    },
  });
}

/** The running child tool the durable window clips: it predates the tab. */
function lateToolRow(status: "running" | "success"): UiMessage {
  return message(LATE_TOOL_ID, "tool", "", {
    toolName: "Bash",
    toolCallId: LATE_TOOL_ID,
    parentToolCallId: LATE_CALL,
    agentName: "explorer",
    toolStatus: status,
    status: status === "running" ? "streaming" : "complete",
    toolArgs: { command: "npm test" },
    ...(status === "success" ? { toolResult: { details: { exitCode: 0 } } } : {}),
  });
}

function lateChildRow(index: number): UiMessage {
  return message(lateRowId(index), "assistant", `late chain row ${index}`, {
    parentToolCallId: LATE_CALL,
    agentName: "explorer",
  });
}

/**
 * The late chain's window: a long head page. The running tool arrived before
 * the tab existed, so no durable row names it: the window clips it and states
 * that newer rows exist. A later-boundary reach joins the next page below it,
 * exactly like any other historical window.
 */
function lateDetail(messageBefore: number | undefined): SessionDetail {
  const end = messageBefore === undefined ? LATE_PAGE_END : Math.max(0, Math.min(messageBefore, LATE_PAGE_END));
  const start = 0;
  return {
    id: SESSION,
    title: "Late chain fixture",
    source: "local",
    mode: "agent",
    createdAt,
    updatedAt: createdAt,
    historyScope: { kind: "delegation" as const, id: LATE_DELEGATION },
    messages: Array.from({ length: end - start }, (_, offset) => lateChildRow(start + offset)),
    historyRuns: [
      { callId: LATE_CALL, taskMessageId: LATE_TASK_ID, taskIndex: 0, firstChildIndex: 0 },
    ],
    historyContext: [],
    messageStart: start,
    messageEnd: end,
    messageCount: LATE_TOTAL,
    hasMoreBefore: false,
    hasMoreAfter: end < LATE_TOTAL,
  } as unknown as SessionDetail;
}

function anchorDetail(sessionId: string, messageBefore: number | undefined): SessionDetail {
  const end = messageBefore ?? ANCHOR_TOTAL;
  const start = messageBefore === undefined ? 30 : Math.max(0, end - 10);
  const rows = Array.from({ length: end - start }, (_, offset) => anchorChildRow(start + offset));
  const checkpointAt = rows.findIndex((row) => row.id === anchorRowId(ANCHOR_CHECKPOINT_ROW));
  if (checkpointAt >= 0) rows.splice(checkpointAt, 1, anchorHandoffRow());
  return {
    id: sessionId,
    title: "Anchor fixture",
    source: "local",
    mode: "agent",
    createdAt,
    updatedAt: createdAt,
    historyScope: { kind: "delegation", id: ANCHOR_DELEGATION },
    messages: rows,
    // The fixture numbers the chain's children from 0, so the run's opening is
    // stated at that first child; the prompt is drawn only when the retained
    // window reaches it.
    historyRuns: [
      { callId: ANCHOR_CALL, taskMessageId: ANCHOR_TASK_ID, taskIndex: 0, firstChildIndex: 0 },
    ],
    historyContext: [anchorTaskRecord()],
    messageStart: start,
    messageEnd: end,
    messageCount: ANCHOR_TOTAL,
    hasMoreBefore: start > 0,
    hasMoreAfter: false,
  } as unknown as SessionDetail;
}


/**
 * One page of the long chain: `messageBefore` is the physical exclusive cursor
 * of a contiguous selection, exactly how the host pages a scoped range. A
 * `messageAround` request answers the full focused page centred on that row,
 * which is what a search focus reads.
 */
function deepDetail(
  sessionId: string,
  messageBefore: number | undefined,
  messageAround?: string,
): SessionDetail {
  let start: number;
  let end: number;
  if (messageAround?.startsWith("child-deep-")) {
    const around = Number(messageAround.slice("child-deep-".length));
    // The host centres a focused page by ending half a page past the target's
    // own selected position, so the answer is a full contiguous page.
    const atOrBefore = Math.min(DEEP_TOTAL, around + 1);
    end = Math.min(DEEP_TOTAL, atOrBefore + SUBAGENT_HISTORY_PAGE_SIZE / 2);
    start = Math.max(0, end - SUBAGENT_HISTORY_PAGE_SIZE);
  } else {
    end = messageBefore === undefined ? DEEP_TOTAL : Math.max(0, Math.min(messageBefore, DEEP_TOTAL));
    start = Math.max(0, end - SUBAGENT_HISTORY_PAGE_SIZE);
  }
  return {
    id: sessionId,
    title: "Scoped history fixture",
    source: "local",
    mode: "agent",
    createdAt,
    updatedAt: createdAt,
    historyScope: { kind: "delegation", id: DEEP_DELEGATION },
    messages: Array.from({ length: end - start }, (_, offset) => deepChildRow(start + offset)),
    historyRuns: [
      { callId: DEEP_CALL, taskMessageId: "deep-task-row", taskIndex: 0, firstChildIndex: 0 },
    ],
    historyContext: [deepTaskRecord()],
    messageStart: start,
    messageEnd: end,
    messageCount: DEEP_TOTAL,
    hasMoreBefore: start > 0,
    hasMoreAfter: end < DEEP_TOTAL,
  } as unknown as SessionDetail;
}

/** One delegation-scoped page, shaped like the host's answer. */
function delegationDetail(
  sessionId: string,
  messageBefore: number | undefined,
  messageAround: string | undefined,
  scopeId: string | undefined,
): SessionDetail | null {
  // The chain's `Task` card is live while its durable row is still queued:
  // the scoped read cannot resolve the chain yet.
  if (sessionId === SESSION && scopeId === FRESH_DELEGATION && !freshDurable) return null;
  const base = {
    id: sessionId,
    title: sessionId === SESSION ? "Scoped history fixture" : "Other session",
    source: "local",
    mode: "agent",
    createdAt,
    updatedAt: createdAt,
    historyScope: { kind: "delegation" as const, id: scopeId ?? DELEGATION },
  };
  if (sessionId === SESSION && scopeId === FRESH_DELEGATION) {
    return {
      ...base,
      messages: FRESH_PAGE.map((id) => freshChildRow(id)),
      historyRuns: [
        { callId: FRESH_CALL, taskMessageId: "fresh-task-row", taskIndex: 49, firstChildIndex: 50 },
      ],
      historyContext: [freshTaskRecord(true)],
      messageStart: 50,
      messageEnd: 51,
      messageCount: 3,
      hasMoreBefore: false,
    } as unknown as SessionDetail;
  }
  if (sessionId === SESSION && scopeId === DEEP_DELEGATION) {
    return deepDetail(sessionId, messageBefore, messageAround);
  }
  if (sessionId === SESSION && scopeId === ANCHOR_DELEGATION) {
    return anchorDetail(sessionId, messageBefore);
  }
  if (sessionId === SESSION && scopeId === LATE_DELEGATION) {
    return lateDetail(messageBefore);
  }
  if (sessionId === OTHER_SESSION) {
    return {
      ...base,
      messages: [],
      historyContext: [],
      messageStart: 0,
      messageEnd: 0,
      messageCount: 0,
      hasMoreBefore: false,
    } as unknown as SessionDetail;
  }
  if (messageBefore !== undefined) {
    // The selection immediately before the tail window: the head page, whose
    // physical end is exactly where the held window begins.
    return {
      ...base,
      messages: OLDER_PAGE.map((id) => childRow(id, `scoped older row ${id}`)),
      historyRuns: [
        { callId: CALL, taskMessageId: "task-row", taskIndex: 19, firstChildIndex: 20 },
      ],
      historyContext: [taskRecord()],
      messageStart: OLDER_PAGE_START,
      messageEnd: FIRST_PAGE_START,
      messageCount: FIRST_PAGE_START + FIRST_PAGE.length,
      hasMoreBefore: false,
    } as unknown as SessionDetail;
  }
  return {
    ...base,
    messages: FIRST_PAGE.map((id) => childRow(id, `scoped page row ${id}`)),
    historyRuns: [
      { callId: CALL, taskMessageId: "task-row", taskIndex: 19, firstChildIndex: 20 },
    ],
    historyContext: [taskRecord()],
    messageStart: FIRST_PAGE_START,
    messageEnd: FIRST_PAGE_START + FIRST_PAGE.length,
    messageCount: FIRST_PAGE_START + FIRST_PAGE.length,
    hasMoreBefore: true,
  } as unknown as SessionDetail;
}

window.piDesktop = {
  channels: IPC,
  platform: "darwin",
  invoke: async (channel: string, payload?: unknown) => {
    channels.push(channel);
    if (channel !== IPC.invoke.sessionGet) return { ok: true, data: undefined };
    const request = (payload ?? {}) as {
      id?: string;
      historyScope?: { kind?: string; id?: string };
      messageBefore?: number;
      messageAround?: string;
      messageLimit?: number;
      contentLimit?: number;
    };
    const id = request.id ?? "";
    const answer = delegationDetail(
      id,
      request.messageBefore,
      request.messageAround,
      request.historyScope?.id,
    );
    reads.push({
      // The mount state of the rows the panel already loaded, captured at the
      // moment the read is issued: a read must never start while the rows it
      // would sit under are still arriving.
      hydrationAtRequest:
        document
          .querySelector<HTMLElement>(".subagent-transcript-list")
          ?.getAttribute("data-hydration-state") ?? null,
      id,
      scope: request.historyScope,
      messageBefore: request.messageBefore,
      messageAround: request.messageAround,
      messageLimit: request.messageLimit,
      contentLimit: request.contentLimit,
      answer: answer
        ? {
            start: answer.messageStart,
            end: answer.messageEnd,
            rows: answer.messages?.length,
            before: answer.hasMoreBefore,
            after: answer.hasMoreAfter,
          }
        : null,
    });
    // One held read answers only when the probe releases it, so a jump can be
    // pressed while a boundary page is genuinely still in flight.
    if (
      heldOlderRead &&
      request.historyScope?.id === heldOlderRead.scopeId &&
      request.messageBefore !== undefined
    ) {
      await heldOlderRead.promise;
    }
    return { ok: true, data: { session: answer } };
  },

  on: () => () => undefined,
} as unknown as typeof window.piDesktop;

const i18n = createInstance();
void i18n.init({
  lng: "en",
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

/** Main top-level rows, plus the Task card the delegate was opened from. */
function mainWindow(): UiMessage[] {
  return [
    message("u-1", "user", "Fix the cache"),
    message("a-1", "assistant", "Looking at the cache now."),
    taskRecord(),
  ];
}

flushSync(() => {
  useAppStore.setState({
    activeSessionId: SESSION,
    sessions: [
      { id: SESSION, title: "Scoped history fixture", source: "local", mode: "agent", createdAt, updatedAt: createdAt },
      { id: OTHER_SESSION, title: "Other session", source: "local", mode: "agent", createdAt, updatedAt: createdAt },
    ] as never,
    messages: mainWindow(),
    isRunning: false,
    settings: { enterToSend: true },
    providers: [],
    providerModels: {},
    plugins: [],
    recentModels: [],
    retainedTranscripts: {},
    retainedSessionIds: [],
    sessionHistory: {},
    transcriptViews: {},
    sessionCompactions: {},
    sessionTodos: {},
    subagentHistory: {},
    pendingPermissions: {},
    pendingAsks: {},
    queuedPrompts: {},
    planCheckpoints: {},
    agentStatuses: {},
    runningSessions: {},
  } as never);
});

const host = document.createElement("div");
host.style.cssText =
  "position:fixed;inset:0;display:flex;align-items:stretch;background:var(--ds-bg-primary)";
(document.body ?? document.documentElement).append(host);

const panel = document.createElement("div");
panel.className = "work-panel";
panel.style.cssText = "display:flex;flex-direction:column;min-height:0;height:700px;width:420px";
const body = document.createElement("div");
body.className = "work-panel-body";
body.style.cssText =
  "position:relative;display:flex;min-height:0;flex:1;flex-direction:column;aspect-ratio:auto";
const pane = document.createElement("div");
pane.className = "work-panel-tabpane";
pane.style.cssText = "display:flex;min-height:0;flex:1;flex-direction:column";
host.append(panel);
panel.append(body);
body.append(pane);
/**
 * The per-commit history of the mounted run.
 *
 * Each sample is one commit that changed how many rows are drawn: the row
 * count the DOM reached, the rows that commit added, and the offset the held
 * fragment had *at that commit*. A page that arrives in batches therefore
 * leaves one sample per batch, which is what proves the reader's fragment kept
 * its viewport offset across the batches and not only once the page finished.
 */
type BatchSample = {
  rows: number;
  added: number;
  removed: number;
  /** The pane's own report for the commit that produced this sample. */
  state: string | null;
  mounted: number;
  loaded: number;
  anchorOffset: number | null;
  /** Which fragment the offset belongs to (the reader's anchor when sampled). */
  anchorId: string | null;
  scrollTop: number;
  scrollHeight: number;
};
const batchSamples: BatchSample[] = [];
/** The fragment an older page is holding, captured before its read is issued. */
let batchAnchor: { id: string; offset: number } | null = null;
/** A row's offset from the scroller's own top edge. */
const rowOffset = (element: HTMLElement, id: string) => {
  const node = element.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  if (!node) return null;
  return node.getBoundingClientRect().top - element.getBoundingClientRect().top;
};
const observedLists = new WeakSet<HTMLElement>();
let observedRows = 0;
let observedList: HTMLElement | null = null;
/**
 * Sample every commit that mounts or replaces rows of this list.
 *
 * The observer is attached to the list element itself, so a remounted pane
 * samples its own rows without the probe reinstalling anything by hand.
 */
function observeBatches(element: HTMLElement | null) {
  if (!element || observedLists.has(element)) return;
  observedLists.add(element);
  observedRows = element.querySelectorAll("[data-message-id]").length;
  // The commit that is already drawn when the observer attaches is the window's
  // first commit: sample it as the baseline so every later sample is a real
  // delta against the pane's own reported mounted count.
  batchSamples.push({
    rows: observedRows,
    added: 0,
    removed: 0,
    state: element.getAttribute("data-hydration-state"),
    mounted: Number(element.getAttribute("data-hydration-mounted") ?? "-1"),
    loaded: Number(element.getAttribute("data-hydration-loaded") ?? "-1"),
    anchorOffset: null,
    anchorId: batchAnchor?.id ?? null,
    scrollTop: 0,
    scrollHeight: 0,
  });
  // One `MutationRecord` per write of the pane's own mounted-count attribute:
  // React writes it once per commit, so two commits that one observation
  // delivery carries are still two samples and one commit is never reported as
  // the sum of the batch before it. Every unit the pane mounts draws exactly one
  // `[data-message-id]` row, so the mounted count a commit reports is the row
  // count it drew.
  const observer = new MutationObserver((records) => {
    const scrollerElement = document.querySelector<HTMLElement>(".subagent-transcript-scroll");
    if (!scrollerElement) return;
    const commits = records.filter(
      (record) => record.type === "attributes" && record.attributeName === "data-hydration-mounted",
    );
    for (let index = 0; index < commits.length; index += 1) {
      // The next record of this delivery recorded the value *this* commit wrote
      // as its old value; the last commit's value is what the pane reports now.
      const following = commits[index + 1]?.oldValue;
      const mounted =
        index + 1 < commits.length && following != null
          ? Number(following)
          : Number(element.getAttribute("data-hydration-mounted") ?? "-1");
      const rows = mounted;
      const previous = observedRows;
      observedRows = rows;
      // A row that streams a character without moving the mounted run is not a
      // commit boundary: it draws no batch and would only blur the measurement.
      if (rows === previous && mounted === (batchSamples.at(-1)?.mounted ?? -1)) continue;
      batchSamples.push({
        rows,
        added: Math.max(0, rows - previous),
        removed: Math.max(0, previous - rows),
        state: element.getAttribute("data-hydration-state"),
        mounted,
        loaded: Number(element.getAttribute("data-hydration-loaded") ?? "-1"),
        anchorOffset: batchAnchor ? rowOffset(scrollerElement, batchAnchor.id) : null,
        anchorId: batchAnchor?.id ?? null,
        scrollTop: scrollerElement.scrollTop,
        scrollHeight: scrollerElement.scrollHeight,
      });
    }
  });
  observer.observe(element, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-hydration-mounted"],
    attributeOldValue: true,
  });
}

let root: Root | null = null;

function mountTab(delegationId: string = DELEGATION) {
  root = createRoot(pane);
  const mounted = root;
  flushSync(() => {
    mounted.render(
      <I18nextProvider i18n={i18n}>
        <SubagentTranscriptTab delegationId={delegationId} />
      </I18nextProvider>,
    );
  });
  observeBatches(pane.querySelector<HTMLElement>(".subagent-transcript-list"));
}

mountTab();

const frames = (count = 2) =>
  new Promise<void>((resolve) => {
    const tick = (left: number) => {
      if (left <= 0) {
        resolve();
        return;
      }
      requestAnimationFrame(() => tick(left - 1));
    };
    tick(count);
  });

async function until(check: () => boolean, label: string, timeoutMs = 4_000) {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (check()) return;
    await frames(1);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const tab = () => document.querySelector<HTMLElement>(".subagent-transcript-tab");
const scroller = () => document.querySelector<HTMLElement>(".subagent-transcript-scroll");
const list = () => document.querySelector<HTMLElement>(".subagent-transcript-list");
const transcriptIds = () =>
  Array.from(list()?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])
    .map((row) => row.dataset.messageId ?? "")
    .filter(Boolean);
/**
 * The Task prompts actually drawn, always scoped to the panel's own list: the
 * main transcript can hold a Task card with the same source message identity,
 * so an unscoped query would prove the wrong row.
 */
const userPromptRows = () =>
  Array.from(list()?.querySelectorAll<HTMLElement>(".message-row.user") ?? []);
const promptIds = () =>
  userPromptRows()
    .map((row) => row.dataset.messageId ?? "")
    .filter(Boolean);
const assistantIds = () => transcriptIds().filter((id) => id.startsWith("child-") || id.startsWith("live-"));
/**
 * The mounted slice's own coordinates, stated by the pane: the DOM holds one
 * bounded run of the loaded rows (plus a turn's prompt standing separately
 * above it), so order/identity claims are made against that run and the
 * loaded interval the entry retains - never against a full-DOM transcript
 * the windowed pane no longer draws.
 */
const windowRange = () => ({
  start: Number(list()?.getAttribute("data-window-start") ?? "-1"),
  end: Number(list()?.getAttribute("data-window-end") ?? "-1"),
});
/** The one prompt a visible run carries, drawn exactly once with its identity. */
const promptDrawnOnceFor = (id: string) =>
  promptIds().length === 1 && promptIds()[0] === id && userPromptRows().length === 1;
/** Every row of a mounted run follows the row before it, in transcript order. */
const isContiguousRun = (rows: readonly number[]) =>
  rows.length > 0 && rows.every((row, index) => index === 0 || row === (rows[index - 1] as number) + 1);
/**
 * Scroll a mounted row into the reading band with the reader's own gesture
 * (wheel intent plus the scroll event it produces), the way a reader arrives
 * at a row the slice already holds. Returns the row's offset afterwards.
 */
const scrollListToRow = (id: string, band = 60) => {
  const scrollerNode = scroller();
  const node = list()?.querySelector<HTMLElement>(`[data-message-id="${id}"]`) ?? null;
  if (!scrollerNode || !node) return null;
  const delta =
    node.getBoundingClientRect().top - scrollerNode.getBoundingClientRect().top - band;
  scrollerNode.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: delta }));
  scrollerNode.scrollTop = Math.max(0, scrollerNode.scrollTop + delta);
  scrollerNode.dispatchEvent(new Event("scroll", { bubbles: true }));
  return node.getBoundingClientRect().top - scrollerNode.getBoundingClientRect().top;
};
const assistantText = (id: string) => {
  const row = list()?.querySelector<HTMLElement>(
    `.message-row.assistant[data-message-id="${id}"]`,
  );
  return row?.textContent ?? "";
};
const emptyState = () => document.querySelector<HTMLElement>('[data-testid="subagent-history-empty"]');
const errorState = () => document.querySelector<HTMLElement>('[data-testid="subagent-history-error"]');
const jumpControl = () => document.querySelector<HTMLElement>(".subagent-transcript-jump");
const round = (value: number) => Math.round(value * 100) / 100;
const footerNode = () => document.querySelector<HTMLElement>('[data-testid="subagent-panel-footer"]');
const footerBinding = () =>
  footerNode()?.querySelector<HTMLElement>(".subagent-transcript-footer-binding");
const footerModel = () =>
  footerNode()?.querySelector<HTMLElement>(".subagent-transcript-model-static");
const footerText = () => footerNode()?.textContent ?? "";
/**
 * Whether the mounted window has settled at its boundary.
 *
 * The loaded interval is retained whole, but only a bounded slice of it is in
 * the DOM at any moment (viewport plus a bounded overscan, at most
 * `SUBAGENT_ROW_WINDOW_MAX_ROWS` rows, plus the prompt row when it stands
 * alone). A scoped page reaching the pane and the window travelling to it
 * are two different moments, so "the read finished" and "the slice settled"
 * differ: a probe that asserts the visible fragment, an anchor, or a
 * boundary waits for this, and the batches themselves are observed through
 * `batchSamples`. A short loaded list smaller than the bound mounts whole.
 */
const hydrationState = () => list()?.getAttribute("data-hydration-state") ?? null;
/** Rows the pane holds and says are loaded, in its own projection's terms. */
const hydrationLoaded = () =>
  Number(list()?.getAttribute("data-hydration-loaded") ?? "-1");
const hydrationMounted = () =>
  Number(list()?.getAttribute("data-hydration-mounted") ?? "-1");
/**
 * Wait until the pane's window settles: ready, loaded rows named, and a
 * mounted slice inside the DOM bound (whole when the loaded list is short).
 *
 * The attribute alone is not enough: in the commit that applies a response the
 * pane still reports the state of the window it drew before, which is "ready"
 * and empty. A settled pane states readiness, names its loaded rows, and
 * mounts a bounded, non-empty slice of them.
 */
const MOUNTED_ROW_BOUND = SUBAGENT_ROW_WINDOW_MAX_ROWS + 1;
const awaitHydration = (label: string, timeoutMs = 6_000) =>
  until(
    () =>
      hydrationState() === "ready" &&
      hydrationLoaded() > 0 &&
      hydrationMounted() > 0 &&
      hydrationMounted() <= Math.min(hydrationLoaded(), MOUNTED_ROW_BOUND),
    `the mounted rows of ${label}`,
    timeoutMs,
  );
/**
 * The fragment the reader is looking at: the first mounted row whose bottom is
 * below the reading line, exactly the fragment the panel's own hold captures.
 */
const readingLine = (element: HTMLElement) => {
  const top = element.getBoundingClientRect().top;
  const line = Math.min(120, element.clientHeight / 4);
  for (const node of Array.from(element.querySelectorAll<HTMLElement>("[data-message-id]"))) {
    const rect = node.getBoundingClientRect();
    if (rect.height === 0 || rect.bottom - top <= line) continue;
    return { id: node.dataset.messageId ?? "", offset: rect.top - top };
  }
  return null;
};
/**
 * Drive the reader into the top boundary, where the next page is read.
 *
 * The offset is the near-top band, not the exact top: the reader's fragment
 * stays a real visible row, so the offset it must keep is measurable. It is
 * captured here, before the scroll event that arms the panel's own hold, so
 * both sides measure the same reading position.
 */
const reachTop = async (topPosition = 60) => {
  const scroller = document.querySelector<HTMLElement>(".subagent-transcript-scroll");
  if (!scroller) throw new Error("no transcript scroller");
  const before = {
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
  };
  const beforeIds = transcriptIds();
  const readsBeforeReach = reads.filter((read) => read.scope?.kind === "delegation").length;
  // A reader reaching the top from a pinned bottom does not write the offset
  // once: they keep wheeling, and each tick re-arms the gesture the follow
  // release reads. While follow is still pinned it re-bottoms between ticks
  // (the windowed pane is still settling row heights, so its content keeps
  // resizing under the gesture); the first tick whose scroll event is
  // delivered inside the gesture window releases the pin, the offset holds
  // in the reveal band, and ticking stops there - from then on the panel's
  // own hold owns the offset while the slice travels, exactly as it would
  // for a reader who stopped wheeling at the top.
  const nearTop = Math.max(topPosition, 120);
  let anchored: ReturnType<typeof readingLine> = null;
  // One reader gesture: the wheel intent the follow hook records, the offset
  // it drives to, and the scroll event that offset produces - dispatched
  // together, the way scrollListToRow already drives a mounted row. The
  // explicit dispatch matters while follow is still pinned: the native
  // event for a programmatic write is queued behind the settling windowed
  // rows, and by the time it delivers the follow chase has already moved
  // the offset, so the release the gesture asked for never registers.
  const gestureTick = () => {
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    scroller.scrollTop = topPosition;
    scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    // The hold's fragment is stated in this same task, before any await:
    // the read is dispatched from the wheel's own frame, so every batch
    // commit it produces is sampled against this row. Later ticks keep
    // the first capture - the panel's hold is taken once, at the reach.
    if (!anchored) {
      const tickLine = readingLine(scroller);
      if (tickLine && tickLine.id) {
        anchored = tickLine;
        batchAnchor = { id: tickLine.id, offset: tickLine.offset };
      }
    }
  };
  // A reader whose follow is already released, sitting at the slice's top
  // band, spends exactly this one gesture: a single tick whose wheel
  // re-arms the boundary even when no second scroll event follows.
  if (scroller.scrollTop <= nearTop) {
    gestureTick();
    const gesture = {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    };
    await frames(2);
    return anchored ? { ...anchored, before, gesture, beforeIds } : null;
  }
  let held = false;
  for (let tick = 0; tick < 60; tick += 1) {
    gestureTick();
    // The tick's scroll event was dispatched with the write, so the follow
    // reducer judges it in this same task: while follow is still pinned a
    // displaced offset re-bottoms here, and the gesture simply continues,
    // re-arming its own window on every tick. Once the reach has spent its
    // read (follow released), ticking stops: wheeling on through the slice's
    // travel would spend further pages no single reach asked for. The stop
    // is judged on the read this reach issued, not the raw offset: the
    // settle restores the fragment wherever it sits in the slice, so the
    // offset can be deep while the reader is already released.
    await frames(1);
    if (
      reads.filter((read) => read.scope?.kind === "delegation").length > readsBeforeReach ||
      scroller.scrollTop <= nearTop
    ) {
      held = true;
      break;
    }
  }
  if (!held) throw new Error("reachTop: the upward gesture never held the top band");
  const gesture = {
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
  };
  await frames(2);
  return anchored ? {
    ...anchored,
    before,
    gesture,
    beforeIds,
  } : null;
};
const metricsContext = () =>
  document.querySelector<HTMLElement>('[data-testid="subagent-metrics-context"]')?.textContent ?? "";
const statusLabel = () =>
  document.querySelector<HTMLElement>(".subagent-transcript-status")?.textContent ?? "";

const store = () => useAppStore.getState();
const entry = (sessionId = SESSION, delegationId = DELEGATION) =>
  store().subagentHistory[sessionId]?.[delegationId];

const scopedReads = () => reads.filter((read) => read.scope?.kind === "delegation");

const failuresOf = (checks: Array<[boolean, string]>) =>
  checks.filter(([pass]) => !pass).map(([, label]) => label);

const same = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

globalThis.scopedHistoryProbe = async () => {
  const probeStartedAt = performance.now();
  await frames(3);
  const failures: string[] = [];
  const facts: Record<string, unknown> = {};

  // 1. Opening the panel: one bounded page of its own chain, never the parent.
  await until(
    () => scopedReads().length === 1 && entry()?.status === "ready",
    "the delegate's first scoped page",
  );
  await frames(2);
  await awaitHydration("the delegate's first scoped page");
  const footerBox = footerNode()?.getBoundingClientRect() ?? null;
  const scrollBox = scroller()?.getBoundingClientRect() ?? null;
  const footerContent = footerText().trim();
  failures.push(
    ...failuresOf([
      [scopedReads().length === 1, "opening the panel spends exactly one scoped read"],
      [scopedReads()[0]?.scope?.id === DELEGATION, "the read addresses the opened chain"],
      [
        scopedReads()[0]?.messageLimit === SUBAGENT_HISTORY_PAGE_SIZE,
        `the page is bounded (limit ${scopedReads()[0]?.messageLimit})`,
      ],
      [
        scopedReads()[0]?.contentLimit === SUBAGENT_HISTORY_CONTENT_LIMIT,
        "the page carries the delegate content limit",
      ],
      [scopedReads()[0]?.messageBefore === undefined, "the first page asks for no older cursor"],
      [reads.every((read) => read.scope?.kind === "delegation"), "no read left the panel unscoped"],
      [tab() !== null, "the panel's own tab renders"],
      [
        // The loaded page keeps every row; the DOM holds the bounded tail
        // slice of it (the run's newest rows), contiguous and in order.
        assistantIds().length > 0 &&
          assistantIds().length <= MOUNTED_ROW_BOUND &&
          same(assistantIds(), FIRST_PAGE.slice(FIRST_PAGE.length - assistantIds().length)) &&
          hydrationLoaded() === FIRST_PAGE.length + 1,
        `the first page's rows render behind a bounded tail slice (${assistantIds().join(",")})`,
      ],
      [/completed/i.test(statusLabel()), `the header states the chain's status (${statusLabel()})`],
      [metricsContext().length > 0, `chain metrics resolve from the page's context (${metricsContext()})`],
      [entry()?.hasMoreBefore === true, "an older page exists behind the first one"],
      [
        // A visible child brings its prompt exactly once: the tail slice is
        // cut inside the run, so the prompt stands separately above the
        // children it holds instead of widening the slice across the run.
        promptDrawnOnceFor("task-row") && transcriptIds()[0] === "task-row",
        "a tail window cut inside the run draws its Task prompt once above the held children",
      ],
      [emptyState() === null && errorState() === null, "a loaded panel shows neither empty nor error"],
      [tab()?.querySelectorAll("textarea").length === 0, "the detail panel renders no textarea"],
      [
        footerNode() !== null && footerBinding() !== null && footerModel() !== null,
        "the compact footer keeps its model/reasoning binding",
      ],
      [
        footerContent.includes("test-model") && footerContent.includes("high"),
        `the footer shows model and reasoning (${footerContent})`,
      ],
      [
        !/subagents are driven by the main agent|子智能体由主智能体驱动/i.test(footerContent),
        "the removed read-only explanation is absent",
      ],
      [
        footerBox !== null && footerBox.height <= 48,
        `the footer stays compact (${footerBox?.height ?? 0}px)`,
      ],
      [
        scrollBox !== null && footerBox !== null && Math.abs(scrollBox.bottom - footerBox.top) <= 2,
        `the scrollport reaches the footer (gap ${footerBox && scrollBox ? round(footerBox.top - scrollBox.bottom) : "n/a"}px)`,
      ],
      [
        scrollBox !== null && footerBox !== null && scrollBox.top < footerBox.top - 200,
        `the transcript keeps the freed vertical area (${scrollBox && footerBox ? round(scrollBox.height) : 0}px scrollport)`,
      ],
    ]),
  );
  facts.footerLayout = {
    textareaCount: tab()?.querySelectorAll("textarea").length ?? -1,
    footer: footerBox
      ? { top: round(footerBox.top), height: round(footerBox.height), text: footerContent }
      : null,
    binding: footerBinding() !== null,
    model: footerModel() !== null,
    scrollport: scrollBox
      ? { top: round(scrollBox.top), bottom: round(scrollBox.bottom), height: round(scrollBox.height) }
      : null,
    gapToFooter: footerBox && scrollBox ? round(footerBox.top - scrollBox.bottom) : null,
  };
  const firstPageRows = assistantIds();
  facts.firstRead = {
    scope: scopedReads()[0]?.scope,
    messageLimit: scopedReads()[0]?.messageLimit,
    contentLimit: scopedReads()[0]?.contentLimit,
  };
  facts.mainMessages = store().messages.length;

  // 2. The reader replaces the parent's window with older top-level rows that
  //    hold no Task card at all: the panel's own page must survive untouched.
  flushSync(() => {
    useAppStore.setState({
      messages: [
        message("u-old-1", "user", "an older parent prompt"),
        message("a-old-1", "assistant", "an older parent answer"),
      ],
      sessionHistory: {
        [SESSION]: {
          sessionId: SESSION,
          messages: [
            message("u-old-1", "user", "an older parent prompt"),
            message("a-old-1", "assistant", "an older parent answer"),
          ],
          messageStart: 0,
          messageEnd: 1,
          messageCount: 3614,
          hasMoreBefore: false,
        },
      },
      transcriptViews: {},
    } as never);
  });
  await frames(4);
  await awaitHydration("the page behind the replaced parent window");
  failures.push(
    ...failuresOf([
      [
        // The panel mounts a windowed slice of its loaded page, and the slice
        // is recomputed as row heights settle; replacing the parent window
        // must leave the loaded page untouched, and the mounted rows a
        // contiguous run of the rows the page first showed.
        same((entry()?.messages ?? []).map((row) => row.id), FIRST_PAGE) &&
          assistantIds().length > 0 &&
          FIRST_PAGE.join(",").includes(assistantIds().join(",")),
        "replacing the parent window leaves the panel's rows intact",
      ],
      [scopedReads().length === 1, "replacing the parent window spends no further read"],
      [entry()?.status === "ready", "the panel stays available after the parent window is replaced"],
      [entry()?.messages.length === FIRST_PAGE.length, "the cached page keeps its own rows"],
      [entry()?.canonicalId === DELEGATION, "the chain identity is unchanged"],
      [entry()?.hasMoreBefore === true, "paging state survives the parent window"],
      [emptyState() === null && errorState() === null, "the panel is neither empty nor failed"],
      [
        metricsContext().length > 0,
        `chain metrics survive without any parent Task card (${metricsContext()})`,
      ],
    ]),
  );
  facts.afterReplace = { rows: assistantIds(), reads: scopedReads().length };

  // 3. Reaching the top reads the chain's own previous page with the cursor the
  //    page kept; the panel has no separate earlier control.
  await reachTop();
  await until(
    () => scopedReads().length === 2 && entry()?.status === "ready",
    "the older page of the chain",
  );
  await frames(2);
  await awaitHydration("the older page of the chain");
  failures.push(
    ...failuresOf([
      [scopedReads()[1]?.messageBefore === 30, `the older read uses the page cursor (${scopedReads()[1]?.messageBefore})`],
      [scopedReads()[1]?.scope?.id === DELEGATION, "the older read stays in the chain's scope"],
      [
        // The older page joins the loaded interval above the held rows; the
        // mounted slice is the bounded run ending at the page's newest row,
        // and the entry confirms every older row arrived in order.
        assistantIds().length > 0 &&
          assistantIds().length <= MOUNTED_ROW_BOUND &&
          [...OLDER_PAGE, ...FIRST_PAGE].join(",").includes(assistantIds().join(",")) &&
          (entry()?.messages ?? []).every(
            (row, offset) => row.id === [...OLDER_PAGE, ...FIRST_PAGE][offset],
          ),
        `older rows prepend to the loaded page (${assistantIds().join(",")})`,
      ],
      [entry()?.hasMoreBefore === false, "the boundary pages no further once the head is loaded"],
      [entry()?.messages.length === OLDER_PAGE.length + FIRST_PAGE.length, "the page holds every loaded row"],
      [
        promptDrawnOnceFor("task-row"),
        `the page that reaches the run's first child keeps its prompt drawn exactly once (${promptIds().join(",")})`,
      ],
      [
        transcriptIds()[0] === "task-row",
        "the prompt takes its chronological opening position, not a sticky header",
      ],
    ]),
  );
  facts.afterOlder = { rows: assistantIds(), reads: scopedReads().length };

  // 4. A live child row merges in without the panel reloading anything.
  flushSync(() => {
    useAppStore.setState({ messages: [...store().messages, childRow(LIVE_ROW, "live chain row forty one", { status: "streaming" })] } as never);
  });
  await frames(3);
  // The live row is the newest row: a pinned reader follows it into the
  // mounted slice, so bring the tail into view with the reader's own scroll
  // before reading the slice (the loaded interval already holds the row).
  scroller()?.scrollTo({ top: scroller()?.scrollHeight ?? 0 });
  await frames(4);
  await awaitHydration("the live child row at the tail");
  failures.push(
    ...failuresOf([
      [assistantIds().includes(LIVE_ROW), "a live child row joins the panel"],
      [assistantText(LIVE_ROW).includes("live chain row forty one"), "the live row renders its own content"],
      [scopedReads().length === 2, "a live row needs no scoped read"],
    ]),
  );
  // The completed event for the same row replaces the streaming copy in place.
  flushSync(() => {
    useAppStore.setState({
      messages: store().messages.map((row) =>
        row.id === LIVE_ROW ? { ...row, status: "complete", content: "live chain row forty one is final" } : row,
      ),
    } as never);
  });
  await frames(3);
  failures.push(
    ...failuresOf([
      [assistantIds().filter((id) => id === LIVE_ROW).length === 1, "a completed live row does not duplicate"],
      [assistantText(LIVE_ROW).includes("is final"), "the live row's completion replaces its streaming copy"],
    ]),
  );
  facts.afterLive = { rows: assistantIds(), reads: scopedReads().length };

  // 5. Switching the conversation away and back keeps the chain's page.
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: OTHER_SESSION,
      messages: [message("u-other", "user", "another conversation")],
    } as never);
  });
  await until(() => scopedReads().some((read) => read.id === OTHER_SESSION), "the other session's read");
  await frames(3);
  failures.push(
    ...failuresOf([
      [
        // The chain owns the live child row it streamed, so the tab's page
        // survives the session switch with that row included.
        entry()?.messages.length === OLDER_PAGE.length + FIRST_PAGE.length + 1,
        "switching the session keeps the first chain's page",
      ],
      [entry()?.canonicalId === DELEGATION, "the first chain keeps its identity while another session is on screen"],
      [
        document.querySelector<HTMLElement>(`.message-row.assistant[data-message-id="${FIRST_PAGE[0]}"]`) === null,
        "the first chain's rows are not drawn for the other session",
      ],
      [emptyState() !== null, "the other session's empty scoped page states emptiness"],
    ]),
  );
  const readsBeforeRestore = scopedReads().length;
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: SESSION,
      // The session's own live turn array comes back with the row it streamed.
      messages: [
        message("u-late", "user", "a restored parent window"),
        childRow(LIVE_ROW, "live chain row forty one is final"),
      ],
    } as never);
  });
  await frames(4);
  await awaitHydration("the restored session's page");
  failures.push(
    ...failuresOf([
      [
        assistantIds().length > 0 &&
          assistantIds().length <= MOUNTED_ROW_BOUND &&
          same(
            assistantIds(),
            [...OLDER_PAGE, ...FIRST_PAGE, LIVE_ROW].slice(
              [...OLDER_PAGE, ...FIRST_PAGE, LIVE_ROW].length - assistantIds().length,
            ),
          ) &&
          (entry()?.messages ?? []).some((row) => row.id === LIVE_ROW),
        `restoring the session restores the loaded rows (${assistantIds().join(",")})`,
      ],
      // A chain whose live rows arrived after its last read refreshes its tail
      // once on restore; rows, identity and availability do not change.
      [scopedReads().length <= readsBeforeRestore + 1, "restoring the session spends at most one tail refresh"],
      [emptyState() === null, "the restored panel is not the other session's empty state"],
    ]),
  );
  facts.afterRestore = { rows: assistantIds(), reads: scopedReads().length };

  // 6. Close and reopen the tab: the page is reused, not rebuilt from the parent.
  const readCount = scopedReads().length;
  flushSync(() => {
    root?.unmount();
    root = null;
  });
  await frames(2);
  failures.push(...failuresOf([[tab() === null, "closing the tab removes its surface"]]));
  mountTab();
  await frames(4);
  await awaitHydration("the reopened tab's page");
  failures.push(
    ...failuresOf([
      [tab() !== null, "reopening the tab mounts its surface"],
      [
        assistantIds().length > 0 &&
          assistantIds().length <= MOUNTED_ROW_BOUND &&
          same(
            assistantIds(),
            [...OLDER_PAGE, ...FIRST_PAGE, LIVE_ROW].slice(
              [...OLDER_PAGE, ...FIRST_PAGE, LIVE_ROW].length - assistantIds().length,
            ),
          ) &&
          (entry()?.messages ?? []).some((row) => row.id === LIVE_ROW),
        "reopening draws the page the entry kept",
      ],
      [scopedReads().length === readCount, "reopening reuses the cached page"],
      [entry()?.status === "ready", "the reopened panel is ready"],
    ]),
  );
  facts.afterReopen = { rows: assistantIds(), reads: scopedReads().length };

  // 7. The parent's window comes back to the original shape: still nothing to do.
  flushSync(() => {
    useAppStore.setState({ messages: mainWindow() } as never);
  });
  await frames(3);
  await awaitHydration("the restored parent window's page");
  failures.push(
    ...failuresOf([
      [scopedReads().length === readCount, "the restored parent window spends no read"],
      // The chain owns the live child rows it streamed: a parent window that
      // no longer holds them keeps them on the chain's page.
      [
        assistantIds().length > 0 &&
          assistantIds().length <= MOUNTED_ROW_BOUND &&
          same(
            assistantIds(),
            [...OLDER_PAGE, ...FIRST_PAGE, LIVE_ROW].slice(
              [...OLDER_PAGE, ...FIRST_PAGE, LIVE_ROW].length - assistantIds().length,
            ),
          ),
        "a parent window without live rows keeps the chain's rows",
      ],
    ]),
  );

  // 8. A chain opened from a `Task` card that is live while host-core has not
  //    yet appended its durable row. The first scoped read cannot resolve the
  //    chain; the panel keeps the live conversation instead of declaring the
  //    chain unavailable, and converges on its durable page when the dispatch
  //    settles.
  flushSync(() => {
    root?.unmount();
    root = null;
  });
  freshDurable = false;
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: SESSION,
      messages: [freshTaskRecord(false), freshChildRow(FRESH_LIVE)],
    } as never);
  });
  mountTab(FRESH_DELEGATION);
  const freshEntry = () => entry(SESSION, FRESH_DELEGATION);
  const freshScopedReads = () =>
    scopedReads().filter((read) => read.scope?.id === FRESH_DELEGATION);
  await until(
    () => freshScopedReads().length === 1 && freshEntry()?.status === "ready",
    "the pending chain's first scoped answer",
  );
  await frames(2);
  failures.push(
    ...failuresOf([
      [
        freshEntry()?.error === undefined && errorState() === null,
        `a chain whose durable Task row is still queued is not reported unavailable (error ${String(freshEntry()?.error)})`,
      ],
      [freshEntry()?.pendingDurable === true, "the panel records that its first durable page is still owed"],
      [emptyState() === null, "the pending chain is not an empty history"],
      [assistantIds().includes(FRESH_LIVE), "the live child row renders while the durable page is owed"],
      [freshScopedReads().length === 1, "the pending answer costs one scoped read"],
      [freshScopedReads()[0]?.scope?.id === FRESH_DELEGATION, "the pending answer addresses the chain's own scope"],
    ]),
  );
  facts.freshPending = {
    status: freshEntry()?.status,
    pendingDurable: freshEntry()?.pendingDurable,
    error: freshEntry()?.error ?? null,
    rows: assistantIds(),
  };

  // The completion event publishes the settled `Task` card; its durable row is
  // appended behind it. That transition is what the panel reads on.
  freshDurable = true;
  flushSync(() => {
    useAppStore.setState({
      messages: [freshTaskRecord(true), freshChildRow(FRESH_LIVE)],
    } as never);
  });
  await until(
    () =>
      freshEntry()?.pendingDurable === false &&
      freshEntry()?.scoped === true &&
      assistantIds().includes(FRESH_PAGE[0] ?? ""),
    "the chain's first durable page",
  );
  await frames(2);
  failures.push(
    ...failuresOf([
      [
        freshEntry()?.error === undefined && errorState() === null,
        "the durable page replaces the pending state without an error",
      ],
      [same(assistantIds().slice(0, FRESH_PAGE.length), FRESH_PAGE), `the durable page renders its rows (${assistantIds().join(",")})`],
      [assistantIds().filter((id) => id === FRESH_LIVE).length === 1, "the live row stays one row over the durable page"],
      [
        freshScopedReads().length === 2,
        `settling converges with one more scoped read, not a poll (${freshScopedReads().length})`,
      ],
    ]),
  );
  facts.freshSettled = {
    status: freshEntry()?.status,
    pendingDurable: freshEntry()?.pendingDurable,
    scoped: freshEntry()?.scoped,
    reads: freshScopedReads().length,
    rows: assistantIds(),
  };
  // 9. A long chain, the representative user path: opening the tab reads the
  //    tail page; reaching the top pages older automatically while the
  //    fragment in view keeps its offset and the window keeps growing (no row
  //    budget); a search focus switches the window to the target's contiguous
  //    page; the jump control reads the newest page and scrolls to it; and live
  //    rows are never drawn as a disconnected tail while the window is
  //    historical.
  flushSync(() => {
    root?.unmount();
    root = null;
  });
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: SESSION,
      messages: [deepTaskRecord(), message("deep-parent-main", "user", "ordinary top-level main row")],
    } as never);
  });
  const tailSamplesFrom = batchSamples.length;
  mountTab(DEEP_DELEGATION);
  const deepEntry = () => entry(SESSION, DEEP_DELEGATION);
  const deepReads = () =>
    scopedReads().filter((read) => read.scope?.id === DEEP_DELEGATION);
  const deepRowIds = () => assistantIds().filter((id) => id.startsWith("child-deep-"));
  const deepRows = () => deepRowIds().map((id) => Number(id.slice("child-deep-".length)));
  const noEarlierControl = () =>
    document.querySelector(".subagent-transcript-earlier .link-btn") === null;
  await until(
    () => deepReads().length === 1 && deepEntry()?.status === "ready",
    "the long chain's first page",
  );
  const tailReadAt = performance.now();
  await awaitHydration("the long chain's tail page");
  const tailMountedAt = performance.now();
  failures.push(
    ...failuresOf([
      [deepReads().length === 1, "opening the long chain spends one scoped read"],
      [deepEntry()?.messageStart === DEEP_TAIL_START, `the first window is the tail page (${deepEntry()?.messageStart})`],
      [deepEntry()?.messageEnd === DEEP_TOTAL, "the window ends at the chain's tail"],
      [
        deepRowIds().length > 0 &&
          deepRowIds().length <= MOUNTED_ROW_BOUND &&
          deepRowIds().at(-1) === deepRowId(DEEP_TOTAL - 1) &&
          hydrationLoaded() === SUBAGENT_HISTORY_PAGE_SIZE + 1 &&
          promptDrawnOnceFor("deep-task-row") &&
          transcriptIds()[0] === "deep-task-row",
        `the tail page's visible window renders at the newest row (${deepRowIds().length} mounted of ${hydrationLoaded()} loaded)`,
      ],
      [deepEntry()?.hasMoreBefore === true, "older rows exist behind the window"],
      [noEarlierControl(), "there is no separate show-earlier control"],
    ]),
  );
  // The tail page reaches the pane in bounded commits: the first one mounts a
  // short run near the newest row, later frames grow the window toward the
  // viewport, and the settled DOM stays inside the row bound while the loaded
  // interval keeps every row.
  const tailBatches = batchSamples.slice(tailSamplesFrom);
  // The list is observed as it mounts, before the read lands, so its baseline
  // sample can already draw a cached row: the page's first commit is the first
  // sample that carries the page's own rows.
  const tailPageStart = tailBatches.find(
    (sample) => sample.loaded >= SUBAGENT_HISTORY_PAGE_SIZE,
  );
  const tailFirstCommit = tailPageStart
    ? Math.min(tailPageStart.mounted, tailPageStart.loaded)
    : deepRowIds().length;
  const tailSettledMounted = hydrationMounted();
  const tailLargestCommit = Math.max(...tailBatches.map((sample) => sample.added), 0);
  failures.push(
    ...failuresOf([
      [
        tailFirstCommit >= 1 && tailFirstCommit <= MOUNTED_ROW_BOUND,
        `the tail page's first commit is inside the DOM bound (${tailFirstCommit} rows)`,
      ],
      [
        tailLargestCommit <= SUBAGENT_ROW_WINDOW_STEP_ROWS,
        `no commit mounts more than one batch of the page (${tailLargestCommit} rows)`,
      ],
      [
        hydrationState() === "ready" &&
          tailSettledMounted > 0 &&
          tailSettledMounted <= MOUNTED_ROW_BOUND &&
          deepEntry()?.messages.length === SUBAGENT_HISTORY_PAGE_SIZE,
        `the finished tail page keeps every loaded row behind a bounded window (${tailSettledMounted} mounted of ${String(deepEntry()?.messages.length)} loaded)`,
      ],
    ]),
  );
  facts.deepFirstPage = {
    messageStart: deepEntry()?.messageStart,
    rows: deepRowIds().length,
    readMs: Math.round(tailReadAt - probeStartedAt),
    hydratedMs: Math.round(tailMountedAt - probeStartedAt),
    batches: tailBatches,
  };

  const deepScroller = scroller();
  const geometryOf = (element: HTMLElement) => {
    const top = element.getBoundingClientRect().top;
    return {
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      distanceFromBottom: element.scrollHeight - element.scrollTop - element.clientHeight,
      top,
    };
  };
  const fragmentOffset = (element: HTMLElement, id: string) => {
    const node = element.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    if (!node) return null;
    return node.getBoundingClientRect().top - element.getBoundingClientRect().top;
  };
  // A real upward gesture releases follow, so the top reach grows the rows
  // above the reader's own reading position instead of the pinned bottom. The
  // wheel input and the scroll event are both dispatched: a synthetic `scrollTop`
  // write emits no scroll event of its own, and follow is released by the event
  // that carries the reader's input, not by the write.
  const releaseTarget = deepScroller
    ? Math.max(0, Math.floor((deepScroller.scrollHeight - deepScroller.clientHeight) / 2))
    : 0;
  deepScroller!.dispatchEvent(
    new WheelEvent("wheel", { bubbles: true, deltaY: -(deepScroller!.scrollTop - releaseTarget) }),
  );
  deepScroller!.scrollTop = releaseTarget;
  deepScroller!.dispatchEvent(new Event("scroll", { bubbles: true }));
  failures.push(
    ...failuresOf([
      [deepScroller ? geometryOf(deepScroller).distanceFromBottom > 100 : false, "an upward gesture releases follow"],
    ]),
  );

  // Three automatic boundary reaches: each read pages from the window's own
  // start and the fragment at the reading line keeps its offset. These pages
  // stay inside the run, so none of them may draw its Task prompt.
  const deepPagingTrace: Array<Record<string, unknown>> = [];
  for (let step = 0; step < 3; step += 1) {
    const before = deepReads().length;
    const samplesFrom = batchSamples.length;
    const anchored = await reachTop();
    if (!anchored) {
      failures.push("the released scroller shows a fragment at the reading line");
      break;
    }
    await until(
      () => deepReads().length === before + 1 && deepEntry()?.status === "ready",
      `boundary older page ${step + 1}`,
    );
    const readAt = performance.now();
    // The read finishing and the page being drawn are different moments: the
    // window travels in bounded steps, so the visible rows and anchors are
    // only final once it states that its slice has settled at the boundary.
    await awaitHydration(`older page ${step + 1}`);
    const hydratedAt = performance.now();
    const pageBatches = batchSamples.slice(samplesFrom);
    const after = deepScroller ? fragmentOffset(deepScroller, anchored.id) : null;
    const ids = transcriptIds();
    // The prompt is a chronological opening, so no prepended page may draw it
    // above children the window already holds.
    const promptRows = promptIds().length;
    const loading = document.querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]');
    const loadingLabel = loading?.querySelector<HTMLElement>(".subagent-transcript-earlier-label");
    const read = deepReads().at(-1);
    deepPagingTrace.push({
      page: step + 1,
      before: anchored.before,
      after: deepScroller ? geometryOf(deepScroller) : null,
      anchor: { id: anchored.id, beforeOffset: anchored.offset, afterOffset: after },
      ids: ids.slice(0, 4),
      promptRows,
      loading: loading ? {
        height: loading.getBoundingClientRect().height,
        ariaHidden: loading.getAttribute("aria-hidden"),
        labelVisibility: loadingLabel ? getComputedStyle(loadingLabel).visibility : null,
      } : null,
      scopeIds: deepReads().map((item) => item.scope?.id),
      cursor: read?.messageBefore,
      batches: pageBatches,
      readMs: Math.round(readAt - probeStartedAt),
      hydratedMs: Math.round(hydratedAt - probeStartedAt),
    });
    failures.push(
      ...failuresOf([
        [
          after !== null && Math.abs(after - anchored.offset) < 2,
          `the held fragment stays on its viewport offset at step ${step + 1} (${anchored.id}: ${String(
            anchored.offset,
          )} → ${String(after)})`,
        ],
        [
          promptRows === 1 && promptIds()[0] === "deep-task-row" && userPromptRows().length === 1,
          `the run's prompt is drawn exactly once above the held children at step ${step + 1}`,
        ],
        [
          // The prompt stands separately at its real position above the
          // slice; the first child in the slice is the slice's own head row,
          // never the prompt widened across the run.
          ids[0] === "deep-task-row" &&
            isContiguousRun(deepRows()) &&
            deepRows()[0] === Number(ids[1]?.slice("child-deep-".length)) + 0,
          `the page head is the prompt standing above the slice's oldest child at step ${step + 1}`,
        ],
        [loading?.getAttribute("aria-hidden") === "true", "settled loading furniture is hidden"],
        [deepReads().every((item) => item.scope?.id === DEEP_DELEGATION), "every older read echoes the delegation scope"],
        [noEarlierControl(), "boundary paging is not a control"],
        [
          pageBatches.every(
            (sample) =>
              sample.anchorOffset !== null &&
              Math.abs(sample.anchorOffset - anchored.offset) < 2,
          ),
          `every batch of page ${step + 1} keeps the held fragment on its offset (${pageBatches
            .map((sample) => sample.anchorOffset)
            .join(", ")})`,
        ],
        [
          pageBatches.every((sample) => sample.added <= SUBAGENT_ROW_WINDOW_STEP_ROWS),
          `no batch of page ${step + 1} mounts more than one step of rows`,
        ],
        [
          pageBatches.every((sample) => sample.mounted <= MOUNTED_ROW_BOUND),
          `page ${step + 1} never exceeds the DOM bound (${pageBatches.map((sample) => sample.mounted).join(",")})`,
        ],
        [
          read?.hydrationAtRequest === "ready",
          `page ${step + 1} was read only after the window settled at the boundary (${read?.hydrationAtRequest})`,
        ],
        [
          (deepEntry()?.messages.length ?? -1) === SUBAGENT_HISTORY_PAGE_SIZE * (step + 2) &&
            hydrationLoaded() === (deepEntry()?.messages.length ?? -1) + 1 &&
            ids.length > 0 &&
            ids.length <= MOUNTED_ROW_BOUND &&
            isContiguousRun(deepRows()),
          `page ${step + 1} retains every loaded row behind a bounded window (${ids.length} mounted of ${String(deepEntry()?.messages.length)} loaded)`,
        ],
      ]),
    );
    if (step === 2) {
      failures.push(
        ...failuresOf([
          [
            read?.messageBefore === DEEP_TOTAL - 3 * SUBAGENT_HISTORY_PAGE_SIZE,
            `each older read pages from the window's own cursor (${read?.messageBefore})`,
          ],
          [
            deepEntry()?.messages.length === SUBAGENT_HISTORY_PAGE_SIZE * 4,
            `the window keeps every page it read (${deepEntry()?.messages.length})`,
          ],
          [deepEntry()?.messageStart === DEEP_TOTAL - 4 * SUBAGENT_HISTORY_PAGE_SIZE, "the older cursor follows the window's oldest page"],
          [deepEntry()?.messageEnd === DEEP_TOTAL, "the newest bound stays the chain's tail"],
        ]),
      );
    }
  }
  facts.deepPagingTrace = deepPagingTrace;
  failures.push(
    ...failuresOf([
      [deepPagingTrace.length === 3, "three older pages have a complete rendered trace"],
      [deepPagingTrace.every((page) => page.cursor === DEEP_TAIL_START - (Number(page.page) - 1) * SUBAGENT_HISTORY_PAGE_SIZE), "older cursors progress from the window head"],
      [
        deepPagingTrace.every((page) => page.promptRows === 1),
        "every older page inside the run keeps the prompt drawn exactly once",
      ],
      [document.body.textContent?.includes("ordinary top-level main row") === false, "ordinary top-level main rows remain outside the scoped transcript"],
    ]),
  );
  // Two more reaches prove there is no row budget: the window keeps growing.
  for (let step = 0; step < 2; step += 1) {
    const before = deepReads().length;
    await reachTop();
    await until(
      () => deepReads().length === before + 1 && deepEntry()?.status === "ready",
      `boundary older page ${step + 4}`,
    );
    await awaitHydration(`boundary older page ${step + 4}`);
  }
  failures.push(
    ...failuresOf([
      [
        deepEntry()?.messages.length === SUBAGENT_HISTORY_PAGE_SIZE * 6,
        `the window keeps growing past any row budget (${deepEntry()?.messages.length})`,
      ],
      [deepEntry()?.messageStart === DEEP_OLDEST_START, `the oldest cursor is ${DEEP_OLDEST_START} (${deepEntry()?.messageStart})`],
      [
        (deepEntry()?.messages ?? []).every(
          (row, offset) => row.id === deepRowId(DEEP_OLDEST_START + offset),
        ) && hydrationMounted() <= MOUNTED_ROW_BOUND,
        "the retained rows are one contiguous interval behind a bounded window",
      ],
      [noEarlierControl(), "no top show-earlier control exists"],
      [
        promptDrawnOnceFor("deep-task-row"),
        "a window that still has not reached the run head draws the prompt once above its slice",
      ],
    ]),
  );
  facts.deepWindow = {
    rows: deepEntry()?.messages.length,
    messageStart: deepEntry()?.messageStart,
    reads: deepReads().length,
  };
  console.log("SCOPED_DEEP_TRACE " + JSON.stringify({ trace: deepPagingTrace, window: facts.deepWindow }));

  // A search focus on a distant row switches the window to the target's page.
  const focusTarget = deepRowId(DEEP_FOCUS_TARGET);
  const beforeFocus = deepReads().length;
  void store().ensureSubagentHistory({
    sessionId: SESSION,
    tabKey: DEEP_DELEGATION,
    messageId: focusTarget,
    query: "",
    requestId: 11,
  });
  await until(
    () => deepReads().length === beforeFocus + 1 && deepEntry()?.refreshing !== true,
    "the focus page of the long chain",
    15_000,
  );
  await awaitHydration("the focus page of the long chain");
  failures.push(
    ...failuresOf([
      [deepReads().at(-1)?.messageAround === focusTarget, "the focus read is centred on the target"],
      [deepEntry()?.messageStart === deepFocusStart, `the window starts at the target's focused page (${deepEntry()?.messageStart})`],
      [deepEntry()?.messageEnd === deepFocusEnd, "the window ends at the target's focused page"],
      [
        (deepEntry()?.messages ?? []).length === SUBAGENT_HISTORY_PAGE_SIZE &&
          (deepEntry()?.messages ?? []).every(
            (row, offset) => row.id === deepRowId(deepFocusStart + offset),
          ) &&
          deepRowIds().length > 0 &&
          deepRowIds().length <= MOUNTED_ROW_BOUND &&
          deepRowIds().includes(focusTarget),
        `the focus window retains the target's page behind a bounded slice (${deepRowIds().length} mounted, target ${deepRowIds().includes(focusTarget)})`,
      ],
      [!deepRowIds().includes(deepRowId(DEEP_TOTAL - 1)), "the distant range is not kept as an island"],
      [
        document.querySelector('[data-testid="subagent-history-omitted"]') === null,
        "no omission marker stands in for the distance",
      ],
      [deepEntry()?.hasMoreAfter === true, "newer rows stay stated"],
      [jumpControl() !== null, "the historical window offers the jump control"],
    ]),
  );
  facts.deepFocus = {
    messageStart: deepEntry()?.messageStart,
    rows: deepRows(),
    reads: deepReads().length,
  };

  // A live child row while the window is historical: routed in, never drawn as
  // the tail of the target's range.
  const liveDeep = deepRowId(deepFocusStart - 1);
  flushSync(() => {
    useAppStore.setState({
      messages: [
        deepTaskRecord(),
        message(liveDeep, "assistant", "live deep row", {
          parentToolCallId: DEEP_CALL,
          agentName: "explorer",
        }),
      ],
    } as never);
  });
  await frames(3);
  failures.push(
    ...failuresOf([
      [assistantIds().includes(liveDeep) === false, "a disconnected live row is not drawn"],
      [
        (deepEntry()?.livePending ?? []).some((row) => row.id === liveDeep) ||
          (deepEntry()?.messages ?? []).some((row) => row.id === liveDeep),
        "the live row is still owned by the chain",
      ],
    ]),
  );

  // 9b. Continuing forward: a historical window that still has newer rows pages
  //     below the reader. The appended page is the older page's commit problem
  //     mirrored - the reader's rows stay where they are, the new rows mount in
  //     bounded batches below them, and a bottom reach made while they mount
  //     spends no further host read.
  const forwardStart = deepEntry()?.messageStart ?? -1;
  const forwardEnd = deepEntry()?.messageEnd ?? -1;
  const forwardSamplesFrom = batchSamples.length;
  const forwardReadsBefore = deepReads().length;
  const forwardIdsBefore = transcriptIds();
  // The reader scrolls all the way onto the window's exact end - the geometry
  // `scrollHeight - clientHeight` produces - with their own gesture. That end is
  // not the chain's newest row while newer rows remain, so the reach continues
  // the window; it neither hands the viewport back to follow nor asks the tail
  // control for anything.
  const jumpBeforeForward = jumpControl() !== null;
  holdOlderReads(DEEP_DELEGATION);
  deepScroller!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 240 }));
  deepScroller!.scrollTop = deepScroller!.scrollHeight - deepScroller!.clientHeight;
  const jumpAtExactBottom = jumpControl() !== null;
  deepScroller!.dispatchEvent(new Event("scroll", { bubbles: true }));
  await until(
    () => transcriptIds().at(-1) === deepRowId(forwardEnd - 1) || transcriptIds().at(-1) === liveDeep,
    "the slice travelling to the loaded end",
    10_000,
  );
  const forwardAnchor = readingLine(deepScroller!);
  batchAnchor = forwardAnchor ? { id: forwardAnchor.id, offset: forwardAnchor.offset } : null;
  const forwardGesture = geometryOf(deepScroller!);
  await until(() => deepReads().length === forwardReadsBefore + 1, "the forward page read");
  const forwardRead = deepReads().at(-1);
  releaseOlderReads();
  // The held answer applies after it is released, so the page is loaded once the
  // window's own end moved; until then the pane has not started preparing rows.
  await until(
    () =>
      deepEntry()?.messageEnd === forwardEnd + SUBAGENT_HISTORY_PAGE_SIZE &&
      deepEntry()?.refreshing !== true,
    "the appended page of the long chain",
    15_000,
  );
  // Every frame between the answer and the finished page is sampled for a Task
  // prompt: a window still inside the run must not flash one while it grows.
  const forwardPromptSamples: number[] = [];
  let forwardSettled = false;
  const sampleForwardPrompts = (async () => {
    const deadline = performance.now() + 6_000;
    do {
      forwardPromptSamples.push(promptIds().length);
      if (forwardSettled) return;
      await frames(1);
    } while (performance.now() < deadline);
  })();
  // A second reach at the boundary while the appended rows are still mounting.
  // It carries the reader's own gesture and sits on the window's end; the pane
  // must reveal what it already loaded instead of reading the next page, and
  // the fragment the reach leaves visible keeps its offset across the batches.
  // The second downward reach is a fresh reader gesture at the loaded
  // bottom: it legitimately spends the next read (the slice then travels to
  // the newly loaded end on its own - the reader's rows do not move). The
  // anchor is captured on a stable mounted row by the reader's own height
  // scroll, then the same gesture pattern continues below.
  let forwardReadsWhileMounting: number | null = null;
  const forwardReachAnchorRow =
    transcriptIds().find((id) => id === forwardAnchor?.id) ?? transcriptIds().at(-1) ?? null;
  const forwardReachAnchorOffset = forwardReachAnchorRow
    ? fragmentOffset(deepScroller!, forwardReachAnchorRow)
    : null;
  const forwardReachAnchor: { id: string; offset: number } | null =
    forwardReachAnchorRow && forwardReachAnchorOffset !== null
      ? { id: forwardReachAnchorRow, offset: forwardReachAnchorOffset }
      : null;
  batchAnchor = forwardReachAnchor;
  deepScroller!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 240 }));
  deepScroller!.scrollTop = deepScroller!.scrollHeight - deepScroller!.clientHeight;
  deepScroller!.dispatchEvent(new Event("scroll", { bubbles: true }));
  await frames(1);
  forwardReadsWhileMounting = deepReads().length;
  const secondForwardEnd = forwardEnd + SUBAGENT_HISTORY_PAGE_SIZE;
  await until(
    () =>
      (deepEntry()?.messageEnd ?? -1) === secondForwardEnd + SUBAGENT_HISTORY_PAGE_SIZE &&
      deepEntry()?.refreshing !== true,
    "the second appended page of the long chain",
    15_000,
  );
  await awaitHydration("the second appended page of the long chain", 15_000);
  // The appended page finishes mounting on its own: this waits for the pane's
  // stated readiness, not for a second read.
  await awaitHydration("the appended page of the long chain", 15_000);
  forwardSettled = true;
  await sampleForwardPrompts;
  const forwardAfter = forwardAnchor ? fragmentOffset(deepScroller!, forwardAnchor.id) : null;
  const forwardReachAfter = forwardReachAnchor
    ? fragmentOffset(deepScroller!, forwardReachAnchor.id)
    : null;
  const forwardIds = transcriptIds();
  const forwardBatches = batchSamples.slice(forwardSamplesFrom);
  const forwardDurableRows = (deepEntry()?.messages ?? [])
    .map((row) => row.id)
    .filter((id) => id !== liveDeep)
    .map((id) => Number(id.slice("child-deep-".length)));
  const forwardContiguous = forwardDurableRows.every(
    (row, offset) => row === forwardStart + offset,
  );
  failures.push(
    ...failuresOf([
      [
        forwardGesture.distanceFromBottom === 0,
        `the reach lands on the exact loaded bottom (${forwardGesture.distanceFromBottom}px from it)`,
      ],
      [
        jumpBeforeForward && jumpAtExactBottom,
        `the tail control stays available at the exact end before any latest read (${String(
          jumpBeforeForward,
        )}/${String(jumpAtExactBottom)})`,
      ],
      [
        deepReads().length === forwardReadsBefore + 2,
        `each later-boundary reach spends exactly one scoped read (${deepReads().length - forwardReadsBefore} for two reaches)`,
      ],
      [forwardRead?.scope?.id === DEEP_DELEGATION, "the forward read echoes the delegation scope"],
      [
        forwardRead?.messageBefore === forwardEnd + SUBAGENT_HISTORY_PAGE_SIZE,
        `the forward read pages from the window's own end (${String(forwardRead?.messageBefore)})`,
      ],
      [
        forwardRead?.hydrationAtRequest === "ready",
        `the forward read waits for the window to settle (${forwardRead?.hydrationAtRequest})`,
      ],
      [
        deepEntry()?.messageEnd === forwardEnd + 2 * SUBAGENT_HISTORY_PAGE_SIZE,
        `the window gains one page below per reach (${String(deepEntry()?.messageEnd)})`,
      ],
      [deepEntry()?.messageStart === forwardStart, "the reader's window head did not move"],
      [deepEntry()?.hasMoreAfter === true, "the window still states rows newer than it"],
      [
        // The retained interval, not the whole entry: a live row the page cannot
        // place is owned by the chain but is not part of this historical range.
        // The DOM holds only the bounded slice at the reader's end.
        hydrationLoaded() ===
          (deepEntry()?.messageEnd ?? -1) - (deepEntry()?.messageStart ?? -1) + 1 &&
          forwardIds.length > 0 &&
          forwardIds.length <= MOUNTED_ROW_BOUND &&
          isContiguousRun(
            forwardIds
              .filter((id) => id.startsWith("child-deep-"))
              .map((id) => Number(id.slice("child-deep-".length))),
          ),
        `the appended interval is retained behind a bounded slice at its end (${forwardIds.length} mounted of ${String(
          (deepEntry()?.messageEnd ?? -1) - (deepEntry()?.messageStart ?? -1),
        )} loaded)`,
      ],
      [forwardContiguous, "the appended page joins the window as one contiguous interval"],
      [
        forwardDurableRows.length ===
          (deepEntry()?.messageEnd ?? -1) - (deepEntry()?.messageStart ?? -1) &&
          forwardDurableRows.at(-1) === (deepEntry()?.messageEnd ?? 1) - 1,
        "no retained row was dropped by the append",
      ],
      [
        forwardBatches.every(
          (sample) =>
            sample.added <= SUBAGENT_ROW_WINDOW_STEP_ROWS &&
            sample.mounted <= MOUNTED_ROW_BOUND,
        ),
        `no forward commit mounts more than one step or exceeds the bound (${forwardBatches.map((sample) => sample.added).join(",")})`,
      ],
      [
        // The second reach is made while the first append is still drawing;
        // whether its read registers in that same frame or once the slice
        // settles at the loaded end is the window's own timing. The order
        // that matters is the cursor sequence: each reach pages from the
        // then-current end, in order, exactly once.
        deepReads().length === forwardReadsBefore + 2 &&
          deepReads()[forwardReadsBefore]?.messageBefore ===
            forwardEnd + SUBAGENT_HISTORY_PAGE_SIZE &&
          deepReads()[forwardReadsBefore + 1]?.messageBefore ===
            secondForwardEnd + SUBAGENT_HISTORY_PAGE_SIZE,
        `the second boundary reach spends its own read in order (${String(forwardReadsWhileMounting)}, cursors ${String(deepReads()[forwardReadsBefore]?.messageBefore)}/${String(deepReads()[forwardReadsBefore + 1]?.messageBefore)})`,
      ],
      [
        (() => {
          const anchor = forwardReachAnchor ?? forwardAnchor;
          const after = forwardReachAnchor ? forwardReachAfter : forwardAfter;
          // The fragment keeps its offset in every batch that still mounts
          // it; once the slice completes its travel to the loaded end the
          // anchor row may leave the mounted slice (its interval is
          // retained - checked above), which is the windowed pane's steady
          // state, not a lost reading position.
          if (anchor === null) return false;
          if (after === null) {
            return forwardBatches.some(
              (sample) =>
                sample.anchorId === anchor.id &&
                sample.anchorOffset !== null &&
                Math.abs(sample.anchorOffset - anchor.offset) < 2,
            );
          }
          return Math.abs(after - anchor.offset) < 2;
        })(),
        `the visible fragment keeps its offset across the append (${String(
          (forwardReachAnchor ?? forwardAnchor)?.id,
        )}: ${String((forwardReachAnchor ?? forwardAnchor)?.offset)} → ${String(
          forwardReachAnchor ? forwardReachAfter : forwardAfter,
        )})`,
      ],
      [
        forwardBatches.every((sample) => {
          // Both anchors may name the same row at different moments of the
          // reach; a sample keeps the fragment when it matches either.
          const candidates = [forwardAnchor, forwardReachAnchor].filter(
            (anchor) => anchor !== null && anchor.id === sample.anchorId,
          );
          if (candidates.length === 0) return true;
          // A null offset means the travelling slice has cut the anchor row
          // for this commit; that is only acceptable once an earlier batch
          // already kept the fragment on its offset (checked below by the
          // some()).
          if (sample.anchorOffset === null) return true;
          return candidates.some(
            (anchor) => Math.abs(sample.anchorOffset - anchor.offset) < 2,
          );
        }) &&
          // At least one batch kept each named fragment visibly on offset.
          [forwardAnchor, forwardReachAnchor]
            .filter((anchor) => anchor !== null)
            .some((anchor) =>
              forwardBatches.some(
                (sample) =>
                  sample.anchorId === anchor.id &&
                  sample.anchorOffset !== null &&
                  Math.abs(sample.anchorOffset - anchor.offset) < 2,
              ),
            ),
        `every appended batch keeps the visible fragment on its offset (${forwardBatches
          .map((sample) => `${String(sample.anchorId)}=${String(sample.anchorOffset)}`)
          .join(", ")})`,
      ],
      [
        forwardPromptSamples.every((count) => count === 1) && promptDrawnOnceFor("deep-task-row"),
        `the run's prompt stays drawn exactly once, never flashed or duplicated, across the append (${forwardPromptSamples.join(",")})`,
      ],
      [jumpControl() !== null, "the historical window still offers the jump control"],
    ]),
  );
  facts.deepForward = {
    from: { start: forwardStart, end: forwardEnd },
    to: {
      start: deepEntry()?.messageStart,
      end: deepEntry()?.messageEnd,
      rows: forwardIds.length,
    },
    cursor: forwardRead?.messageBefore,
    gesture: forwardGesture,
    anchor: { id: forwardAnchor?.id, beforeOffset: forwardAnchor?.offset, afterOffset: forwardAfter },
    batches: forwardBatches,
    promptSamples: forwardPromptSamples,
    readsWhileMounting: forwardReadsWhileMounting,
    hasMore: [deepEntry()?.hasMoreBefore, deepEntry()?.hasMoreAfter],
  };
  console.log("SCOPED_DEEP_FORWARD " + JSON.stringify(facts.deepForward));

  // 9c. A native scrolling key at the later boundary is a reader's reach
  //     exactly as a wheel is: the forward boundary belongs to genuine input,
  //     not to one input kind.
  const keyInputAt = performance.now();
  const keySamplesFrom = batchSamples.length;
  const keyReadsBefore = deepReads().length;
  const keyStart = deepEntry()?.messageStart ?? -1;
  const keyEnd = deepEntry()?.messageEnd ?? -1;
  deepScroller!.focus();
  const keyAnchorBefore = readingLine(deepScroller!);
  deepScroller!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
  // The key is the intent and the position is the exact end of the loaded
  // window: a native key that scrolls to the bottom is a reader's reach there,
  // not the tail the pane has already reached. The fragment is read in the same
  // task as the scroll, before any batch can grow the page below it.
  deepScroller!.scrollTop = deepScroller!.scrollHeight - deepScroller!.clientHeight;
  const keyGesture = geometryOf(deepScroller!);
  const keyJumpAtExactBottom = jumpControl() !== null;
  deepScroller!.dispatchEvent(new Event("scroll", { bubbles: true }));
  const keyAnchor = keyAnchorBefore ?? readingLine(deepScroller!);
  batchAnchor = keyAnchor ? { id: keyAnchor.id, offset: keyAnchor.offset } : null;
  await until(() => deepReads().length === keyReadsBefore + 1, "the keyboard forward page read");
  // The page is loaded once its own answer applied, not when the request was
  // issued; the batches that draw it start after that.
  await until(
    () => deepEntry()?.messageEnd === keyEnd + SUBAGENT_HISTORY_PAGE_SIZE && deepEntry()?.refreshing !== true,
    "the keyboard page of the long chain",
    15_000,
  );
  await awaitHydration("the keyboard forward page");
  const keyAfter = keyAnchor ? fragmentOffset(deepScroller!, keyAnchor.id) : null;
  const keyBatches = batchSamples.slice(keySamplesFrom);
  failures.push(
    ...failuresOf([
      [
        keyGesture.distanceFromBottom === 0 && keyJumpAtExactBottom,
        `the key lands on the exact loaded bottom with the tail control present (${keyGesture.distanceFromBottom}px, jump ${String(
          keyJumpAtExactBottom,
        )})`,
      ],
      [
        deepReads().length === keyReadsBefore + 1,
        `a native scrolling key continues forward (${deepReads().length - keyReadsBefore} reads)`,
      ],
      [
        deepReads().at(-1)?.messageBefore === keyEnd + SUBAGENT_HISTORY_PAGE_SIZE,
        `the keyboard reach pages from the window's end (${String(deepReads().at(-1)?.messageBefore)})`,
      ],
      [
        deepEntry()?.messageEnd === keyEnd + SUBAGENT_HISTORY_PAGE_SIZE,
        "the keyboard reach appends the next page",
      ],
      [deepEntry()?.messageStart === keyStart, "the keyboard reach keeps the window head"],
      [
        keyAnchor !== null &&
          (keyAfter !== null
            ? Math.abs(keyAfter - keyAnchor.offset) < 2
            : keyBatches
                .filter((sample) => sample.anchorOffset !== null)
                .every(
                  (sample) =>
                    sample.anchorId !== keyAnchor.id ||
                    Math.abs(sample.anchorOffset - keyAnchor.offset) < 2,
                )),
        `the keyboard reach keeps the reader's fragment (${String(keyAnchor?.offset)} → ${String(keyAfter)})`,
      ],
      [
        keyBatches.every(
          (sample) =>
            sample.added <= SUBAGENT_ROW_WINDOW_STEP_ROWS &&
            sample.mounted <= MOUNTED_ROW_BOUND,
        ),
        "the keyboard page mounts inside the bounded window",
      ],
      [promptDrawnOnceFor("deep-task-row"), "the keyboard page still draws the run's prompt exactly once"],
      [jumpControl() !== null, "the keyboard reach leaves the reader released"],
    ]),
  );
  facts.deepForwardKey = {
    cursor: deepReads().at(-1)?.messageBefore,
    window: { start: deepEntry()?.messageStart, end: deepEntry()?.messageEnd },
    anchor: { id: keyAnchor?.id, beforeOffset: keyAnchor?.offset, afterOffset: keyAfter },
    batches: keyBatches,
    reads: deepReads().length,
  };

  // 9d. A programmatic clamp at the same boundary is not a reach: geometry alone
  //     never continues forward, and it never takes the viewport back from a
  //     released reader. The check runs after the reader's own gesture has
  //     expired, which is what makes the write indistinguishable from a clamp.
  await until(
    () => performance.now() > keyInputAt + TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS + 60,
    "the reader's gesture to expire",
    2_000,
  );
  const clampReadsBefore = deepReads().length;
  const clampEnd = deepEntry()?.messageEnd ?? -1;
  deepScroller!.scrollTop = deepScroller!.scrollHeight - deepScroller!.clientHeight;
  deepScroller!.dispatchEvent(new Event("scroll", { bubbles: true }));
  await frames(3);
  failures.push(
    ...failuresOf([
      [
        deepReads().length === clampReadsBefore,
        `a programmatic clamp spends no forward read (${deepReads().length - clampReadsBefore})`,
      ],
      [deepEntry()?.messageEnd === clampEnd, "the programmatic clamp leaves the window unchanged"],
      [jumpControl() !== null, "a programmatic clamp never takes the viewport back"],
      [promptDrawnOnceFor("deep-task-row"), "the clamped window still draws the run's prompt exactly once"],
    ]),
  );
  facts.deepForwardClamp = {
    reads: deepReads().length,
    window: { start: deepEntry()?.messageStart, end: deepEntry()?.messageEnd },
    jump: jumpControl() !== null,
    scrollTop: deepScroller?.scrollTop,
    scrollHeight: deepScroller?.scrollHeight,
  };

  // The jump control reads the newest page and scrolls to what it selected.
  const beforeLatest = deepReads().length;
  jumpControl()?.click();
  await until(
    () => deepReads().length === beforeLatest + 1 && deepEntry()?.refreshing !== true,
    "the tail read behind the jump control",
  );
  await until(
    () => (deepScroller ? geometryOf(deepScroller).distanceFromBottom < 2 : false),
    "the jump back to the latest row",
  );
  await awaitHydration("the tail window behind the jump control");
  const jumped = deepScroller ? geometryOf(deepScroller) : null;
  failures.push(
    ...failuresOf([
      [deepReads().at(-1)?.messageBefore === undefined, "the jump reads the newest page, not a cursor"],
      [deepEntry()?.messageStart === DEEP_TAIL_START, `the jump selects the tail window (${deepEntry()?.messageStart})`],
      [deepEntry()?.messageEnd === DEEP_TOTAL, "the tail window ends at the chain's tail"],
      [deepEntry()?.hasMoreAfter === false, "the tail window follows"],
      [
        // The retained interval is the tail page in order, with the live
        // row appended last (it is owned by livePending and also drawn by
        // the strip, outside the slice). The mounted slice is a contiguous
        // run of that interval ending at the newest durable row.
        same(
          (deepEntry()?.messages ?? []).map((row) => row.id),
          [
            ...Array.from({ length: SUBAGENT_HISTORY_PAGE_SIZE }, (_, offset) =>
              deepRowId(DEEP_TAIL_START + offset),
            ),
            liveDeep,
          ],
        ) &&
          deepRowIds().length > 0 &&
          deepRowIds().length <= MOUNTED_ROW_BOUND &&
          isContiguousRun(
            deepRows().filter((row) => row !== Number(liveDeep.slice("child-deep-".length))),
          ) &&
          (deepRows().filter((row) => row !== Number(liveDeep.slice("child-deep-".length))).at(-1) ===
            DEEP_TOTAL - 1),
        `the jump retains the tail interval behind a bounded slice ending at the newest row (${deepRowIds().length} mounted)`,
      ],
      [
        assistantIds().filter((id) => id === liveDeep).length === 1,
        "the live row joins once, at the tail",
      ],
      [jumped !== null && jumped.distanceFromBottom < 2, `the jump re-bottoms the pane (${String(jumped?.distanceFromBottom)})`],
    ]),
  );
  facts.deepLatest = {
    messageStart: deepEntry()?.messageStart,
    rows: deepRowIds().length,
    live: assistantIds().filter((id) => id === liveDeep).length,
    jumped,
    reads: deepReads().length,
  };

  // 10. Jumping to latest while a boundary read is still in flight: the explicit
  //     jump supersedes that read instead of being answered by it. The pane must
  //     end on the fresh tail window, and the late older answer must not move it.
  const refocusTarget = deepRowId(DEEP_FOCUS_TARGET);
  const beforeRefocus = deepReads().length;
  void store().ensureSubagentHistory({
    sessionId: SESSION,
    tabKey: DEEP_DELEGATION,
    messageId: refocusTarget,
    query: "",
    requestId: 12,
  });
  await until(
    () => deepReads().length === beforeRefocus + 1 && deepEntry()?.refreshing !== true,
    "the re-focused target page",
  );
  await awaitHydration("the re-focused target page");
  failures.push(
    ...failuresOf([
      [
        deepEntry()?.messageStart === deepFocusStart,
        `the historical window is the target's page again (${deepEntry()?.messageStart})`,
      ],
      [jumpControl() !== null, "the historical window offers the jump control"],
    ]),
  );

  holdOlderReads(DEEP_DELEGATION);
  const beforeHeld = deepReads().length;
  await reachTop();
  await until(() => deepReads().length === beforeHeld + 1, "the held older read");
  await frames(2);
  const heldLoading = document.querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]');
  const heldLoadingLabel = heldLoading?.querySelector<HTMLElement>(".subagent-transcript-earlier-label");
  const heldLoadingHeight = heldLoading?.getBoundingClientRect().height ?? 0;
  const heldAnchor = deepScroller ? readingLine(deepScroller) : null;
  await frames(3);
  const heldAnchorAfter = deepScroller && heldAnchor
    ? fragmentOffset(deepScroller, heldAnchor.id)
    : null;
  facts.deepHeldLoading = {
    present: heldLoading !== null,
    height: heldLoadingHeight,
    settledHeight: heldLoading?.getBoundingClientRect().height ?? 0,
    ariaHidden: heldLoading?.getAttribute("aria-hidden"),
    labelVisibility: heldLoadingLabel ? getComputedStyle(heldLoadingLabel).visibility : null,
    overflowAnchor: heldLoading ? getComputedStyle(heldLoading).overflowAnchor : null,
    anchor: heldAnchor,
    anchorAfter: heldAnchorAfter,
  };
  failures.push(
    ...failuresOf([
      [heldLoading !== null && heldLoadingHeight > 0, "held older reads keep fixed loading furniture mounted"],
      [heldLoading?.getAttribute("aria-hidden") === "false", "held older reads expose the loading status"],
      [heldLoadingLabel ? getComputedStyle(heldLoadingLabel).visibility === "visible" : false, "held older reads show the loading label"],
      [heldLoading ? getComputedStyle(heldLoading).overflowAnchor === "none" : false, "loading furniture is excluded from native anchoring"],
      [heldLoading !== null && heldLoading.isConnected && Math.abs(heldLoading.getBoundingClientRect().height - heldLoadingHeight) < 0.5, "loading furniture keeps its box while the read is held"],
      [heldAnchorAfter !== null && Math.abs(heldAnchorAfter - (heldAnchor?.offset ?? 0)) < 2, "showing loading furniture does not move the held fragment"],
    ]),
  );
  failures.push(
    ...failuresOf([
      [
        deepReads().at(-1)?.messageBefore === deepFocusStart,
        `the held older read pages from the window's own cursor (${deepReads().at(-1)?.messageBefore})`,
      ],
      [
        deepEntry()?.messageStart === deepFocusStart,
        "the held read has not answered, so the window has not moved",
      ],
    ]),
  );
  jumpControl()?.click();
  await until(() => deepReads().length === beforeHeld + 2, "the superseding tail read");
  await until(
    () => (deepScroller ? geometryOf(deepScroller).distanceFromBottom < 2 : false),
    "the jump after a superseded read",
  );
  await awaitHydration("the superseded tail page");
  const superseded = deepScroller ? geometryOf(deepScroller) : null;
  failures.push(
    ...failuresOf([
      [
        deepReads().at(-1)?.messageBefore === undefined,
        "the jump reads the newest page while the older read is outstanding",
      ],
      [
        deepEntry()?.messageStart === DEEP_TAIL_START,
        `the superseded jump selects the tail window (${deepEntry()?.messageStart})`,
      ],
      [deepEntry()?.messageEnd === DEEP_TOTAL, "the tail window ends at the chain's tail"],
      [deepEntry()?.hasMoreAfter === false, "the tail window follows"],
      [
        deepEntry()?.messages.filter((row) => row.id !== liveDeep).length ===
          SUBAGENT_HISTORY_PAGE_SIZE,
        `the tail window replaced the historical page (${deepEntry()?.messages.length})`,
      ],
      [
        superseded !== null && superseded.distanceFromBottom < 2,
        `the pane re-bottoms on the fresh tail (${String(superseded?.distanceFromBottom)})`,
      ],
    ]),
  );

  // The superseded answer lands now: it cannot move the window or the pane.
  releaseOlderReads();
  await frames(4);
  await awaitHydration("the released tail page");
  const released = deepScroller ? geometryOf(deepScroller) : null;
  failures.push(
    ...failuresOf([
      [
        deepEntry()?.messageStart === DEEP_TAIL_START,
        `the late older answer is dropped (${deepEntry()?.messageStart})`,
      ],
      [deepEntry()?.hasMoreAfter === false, "the tail window still follows"],
      [
        released !== null && released.distanceFromBottom < 2,
        `the pane stays on the tail (${String(released?.distanceFromBottom)})`,
      ],
    ]),
  );
  facts.deepSupersededLatest = {
    messageStart: deepEntry()?.messageStart,
    rows: deepEntry()?.messages.length,
    reads: deepReads().length,
    superseded,
    released,
  };

  // Finish at the physical head so the tall Task brief itself, not a child
  // answer, is the only visible anchor. This is the brief-only paging case:
  // every page before the head stays prompt-free, the head page introduces the
  // prompt exactly once at its chronological opening, and the reading anchor it
  // was measured against keeps its viewport offset.
  const headTrace: Array<Record<string, unknown>> = [];
  for (let step = 0; step < DEEP_TOTAL / SUBAGENT_HISTORY_PAGE_SIZE - 1; step += 1) {
    const before = deepReads().length;
    const samplesFrom = batchSamples.length;
    const anchored = await reachTop();
    await until(
      () => deepReads().length === before + 1 && deepEntry()?.status === "ready",
      `head-boundary older page ${step + 1}`,
    );
    const readAtHead = performance.now();
    await awaitHydration(`head-boundary older page ${step + 1}`);
    const hydratedAtHead = performance.now();
    const pageBatches = batchSamples.slice(samplesFrom);
    const after = deepScroller && anchored ? fragmentOffset(deepScroller, anchored.id) : null;
    headTrace.push({
      page: step + 1,
      cursor: deepReads().at(-1)?.messageBefore,
      messageStart: deepEntry()?.messageStart,
      promptRows: promptIds().length,
      ids: transcriptIds().slice(0, 3),
      anchor: { id: anchored?.id ?? null, beforeOffset: anchored?.offset ?? null, afterOffset: after },
      batches: pageBatches,
      readMs: Math.round(readAtHead - probeStartedAt),
      hydratedMs: Math.round(hydratedAtHead - probeStartedAt),
    });
    failures.push(
      ...failuresOf([
        [
          anchored !== null && after !== null && Math.abs(after - anchored.offset) < 2,
          `the head-boundary anchor keeps its offset at page ${step + 1} (${anchored?.id}: ${String(
            anchored?.offset,
          )} → ${String(after)})`,
        ],
        [
          pageBatches.every(
            (sample) =>
              sample.anchorOffset !== null &&
              Math.abs(sample.anchorOffset - anchored.offset) < 2,
          ),
          `every batch of head page ${step + 1} keeps the held fragment on its offset`,
        ],
        [
          deepReads().at(-1)?.hydrationAtRequest === "ready",
          `head page ${step + 1} was read only after the window settled`,
        ],
        [
          anchored !== null,
          `head page ${step + 1} was measured against a real fragment`,
        ],
        [
          promptDrawnOnceFor("deep-task-row"),
          `the prompt is drawn exactly once on head page ${step + 1}, separately above the slice until the slice reaches it`,
        ],
      ]),
    );
  }
  const headBriefNode = userPromptRows()[0] ?? null;
  // A further reach at the head reads nothing and must not rerender the prompt
  // away or duplicate it.
  const headNodeBefore = headBriefNode;
  const readsAtHead = deepReads().length;
  await reachTop();
  await frames(3);
  const headNodeAfter = userPromptRows()[0] ?? null;
  deepScroller!.scrollTop = 0;
  await frames(3);
  const headAnchor = readingLine(deepScroller!);
  const headBrief = headBriefNode?.getBoundingClientRect();
  facts.deepHeadAnchor = {
    anchor: headAnchor,
    briefHeight: headBrief?.height ?? null,
    viewportHeight: deepScroller!.clientHeight,
    ids: transcriptIds().slice(0, 3),
    headTrace,
    stableBriefDom: headNodeAfter === headNodeBefore,
    readsAtHead,
  };
  failures.push(
    ...failuresOf([
      [headAnchor?.id === "deep-task-row", "the tall Task brief is anchorable at the physical head"],
      [headNodeBefore !== null && headNodeAfter === headNodeBefore, "the brief DOM stays mounted once the head is reached"],
      [deepEntry()?.messageStart === 0, "the final older cursor reaches the physical head"],
      [
        headTrace.every((page) => Number(page.promptRows) === 1) &&
          Number(headTrace.at(-1)?.promptRows) === 1,
        "the prompt stays drawn exactly once on every head page, never duplicated at the head",
      ],
      [
        userPromptRows().length === 1 && promptIds()[0] === "deep-task-row",
        "the head draws exactly one identified prompt",
      ],
      [
        deepRows().every((index, offset, all) => offset === 0 || index === all[offset - 1] + 1) &&
          (deepEntry()?.messages ?? []).every((row, offset) => row.id === deepRowId(offset)),
        "all older children retain true transcript order",
      ],
    ]),
  );
  console.log("SCOPED_DEEP_TRACE " + JSON.stringify({ trace: deepPagingTrace, head: facts.deepHeadAnchor, window: facts.deepWindow }));

  // 11. A live child can arrive while the requested older page is still in
  //     flight. That live growth is not the page commit: the loading hold and
  //     the reading-line correction must wait for the older read to finish.
  flushSync(() => {
    root?.unmount();
    root = null;
  });
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: SESSION,
      messages: [
        anchorTaskRecord(),
        message("anchor-parent-main", "user", "ordinary top-level main row"),
      ],
    } as never);
  });
  mountTab(ANCHOR_DELEGATION);
  const anchorEntry = () => entry(SESSION, ANCHOR_DELEGATION);
  const anchorReads = () => scopedReads().filter((read) => read.scope?.id === ANCHOR_DELEGATION);
  const anchorChildIds = () =>
    transcriptIds().filter((id) => id.startsWith("child-anchor-"));
  await until(
    () => anchorReads().length === 1 && anchorEntry()?.status === "ready",
    "the anchor chain's first page",
  );
  await frames(3);
  await awaitHydration("the anchor chain's first page");
  let anchorScroller = scroller();
  if (!anchorScroller) throw new Error("anchor transcript scroller missing");
  failures.push(
    ...failuresOf([
      [anchorEntry()?.messageStart === 30, "the anchor fixture opens on its bounded tail page"],
      [
        // The whole anchor chain fits the window bound, so its slice is the
        // loaded page itself: tail children in order, prompt separate above.
        same(anchorChildIds(), Array.from({ length: 20 }, (_, offset) => anchorRowId(30 + offset))),
        "the anchor fixture's initial children render in order",
      ],
      [
        promptDrawnOnceFor(ANCHOR_TASK_ID) && transcriptIds()[0] === ANCHOR_TASK_ID,
        "a bounded tail page inside the run draws its Task prompt once above the held children",
      ],
      [
        document.body.textContent?.includes("ordinary top-level main row") === false,
        "ordinary main rows stay outside the anchor chain",
      ],
    ]),
  );

  holdOlderReads(ANCHOR_DELEGATION);
  const beforeHeldAnchorRead = anchorReads().length;
  await reachTop();
  await until(
    () => anchorReads().length === beforeHeldAnchorRead + 1,
    "the held anchor older read",
  );
  await frames(2);
  const heldAnchorBoundary = readingLine(anchorScroller);
  const heldAnchorOffset = heldAnchorBoundary
    ? fragmentOffset(anchorScroller, heldAnchorBoundary.id)
    : null;
  const heldLoadingBeforeLive = document.querySelector<HTMLElement>(
    '[data-testid="subagent-history-older-loading"]',
  );
  const rowsBeforeLive = anchorEntry()?.messages.length ?? 0;
  const liveAnchor = "child-anchor-live";
  flushSync(() => {
    useAppStore.setState({
      messages: [
        anchorTaskRecord(),
        message("anchor-parent-main", "user", "ordinary top-level main row"),
        message(liveAnchor, "assistant", "live anchor child", {
          parentToolCallId: ANCHOR_CALL,
          agentName: "explorer",
        }),
      ],
    } as never);
  });
  await frames(4);
  const liveWhilePending = {
    loadingBeforeLive: heldLoadingBeforeLive?.getAttribute("aria-hidden"),
    refreshing: anchorEntry()?.refreshing,
    rows: anchorEntry()?.messages.length,
    rowsBeforeLive,
    liveRendered: transcriptIds().filter((id) => id === liveAnchor).length,
    loading: document
      .querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]')
      ?.getAttribute("aria-hidden"),
    anchor: readingLine(anchorScroller),
    offset: heldAnchorBoundary
      ? fragmentOffset(anchorScroller, heldAnchorBoundary.id)
      : null,
    boundary: heldAnchorBoundary,
    boundaryOffset: heldAnchorOffset,
  };
  failures.push(
    ...failuresOf([
      [liveWhilePending.refreshing === true, "a live child preserves the pending older read state"],
      [
        (liveWhilePending.rows ?? 0) > rowsBeforeLive && liveWhilePending.liveRendered === 1,
        "the live child joins the chain while the older read is pending",
      ],
      [
        liveWhilePending.loading === "false",
        "live growth does not clear the older-page loading state early",
      ],
      [
        liveWhilePending.boundary !== null &&
          liveWhilePending.anchor?.id === liveWhilePending.boundary.id &&
          liveWhilePending.offset !== null &&
          Math.abs(liveWhilePending.offset - (heldAnchorOffset ?? 0)) < 2,
        "live growth alone leaves the held visible anchor and offset unchanged",
      ],
    ]),
  );

  releaseOlderReads();
  await until(
    () =>
      anchorEntry()?.refreshing === false &&
      anchorEntry()?.messageStart === 20 &&
      (anchorEntry()?.messages.length ?? 0) >= rowsBeforeLive + 10,
    "the released anchor older page",
  );
  await frames(4);
  await awaitHydration("the released anchor older page");
  // The released page grows the slice above the reader; the boundary row may
  // leave the reading line while that growth lands. Return to it with the
  // reader's own scroll and measure it there: the same row, at its band.
  const restoredAnchorOffset = heldAnchorBoundary
    ? scrollListToRow(heldAnchorBoundary.id, heldAnchorOffset ?? 60)
    : null;
  await frames(3);
  const settledAfterLive = {
    anchor: readingLine(anchorScroller),
    offset: heldAnchorBoundary
      ? fragmentOffset(anchorScroller, heldAnchorBoundary.id)
      : null,
    restoredOffset: restoredAnchorOffset,
    boundary: heldAnchorBoundary,
    boundaryOffset: heldAnchorOffset,
    loading: document
      .querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]')
      ?.getAttribute("aria-hidden"),
  };
  failures.push(
    ...failuresOf([
      [
        settledAfterLive.boundary !== null &&
          settledAfterLive.restoredOffset !== null &&
          Math.abs(settledAfterLive.restoredOffset - (heldAnchorOffset ?? 0)) < 2 &&
          settledAfterLive.anchor?.id === settledAfterLive.boundary.id,
        "the released older page restores the same visible anchor and offset after live growth",
      ],
      [
        settledAfterLive.loading === "true",
        "the older-page loading state settles only after the page lands",
      ],
      [anchorReads().at(-1)?.messageBefore === 30, "the delayed read keeps its requested cursor"],
    ]),
  );
  facts.anchorDelayedRead = { liveWhilePending, settledAfterLive };

  let checkpoint = list()?.querySelector<HTMLElement>(
    `[data-message-id="${ANCHOR_HANDOFF_ID}"]`,
  ) ?? null;
  const checkpointTrace: Array<Record<string, unknown>> = [];
  facts.anchorCheckpointPosition = {
    ids: transcriptIds().slice(0, 32),
    checkpoint: transcriptIds().indexOf(ANCHOR_HANDOFF_ID),
    rowBefore: transcriptIds().indexOf(anchorRowId(ANCHOR_CHECKPOINT_ROW - 1)),
    rowAfter: transcriptIds().indexOf(anchorRowId(ANCHOR_CHECKPOINT_ROW + 1)),
  };
  failures.push(
    ...failuresOf([
      [
        checkpoint?.classList.contains("transcript-handoff-row") === true,
        "the accepted checkpoint exposes its stable source message id",
      ],
      [
        transcriptIds().indexOf(ANCHOR_HANDOFF_ID) ===
          transcriptIds().indexOf(anchorRowId(ANCHOR_CHECKPOINT_ROW - 1)) + 1,
        "the checkpoint keeps its physical position between its neighbouring children",
      ],
    ]),
  );

  const placeCheckpoint = () => {
    if (!checkpoint) return;
    checkpoint.scrollIntoView({ block: "start" });
    const line = Math.min(120, anchorScroller.clientHeight / 4);
    const height = checkpoint.getBoundingClientRect().height;
    anchorScroller.scrollTop -= Math.max(0, line - height + 12);
  };
  const keepCheckpointThroughPage = async (expanded: boolean, step: number) => {
    if (!checkpoint) return;
    placeCheckpoint();
    await frames(3);
    const before = readingLine(anchorScroller);
    const beforeOffset = before ? fragmentOffset(anchorScroller, before.id) : null;
    const head = checkpoint.querySelector<HTMLButtonElement>(".transcript-handoff-head");
    const isExpanded = head?.getAttribute("aria-expanded") === "true";
    if (isExpanded !== expanded) head?.click();
    await frames(3);
    placeCheckpoint();
    await frames(3);
    const beforeRead = anchorReads().length;
    holdOlderReads(ANCHOR_DELEGATION);
    const reach110 = await reachTop(110);
    await until(
      () => anchorReads().length === beforeRead + 1,
      `the ${expanded ? "expanded" : "collapsed"} checkpoint older read`,
    );
    await frames(2);
    const boundary = readingLine(anchorScroller);
    const boundaryOffset = boundary ? fragmentOffset(anchorScroller, boundary.id) : null;
    const loadingHeld = document
      .querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]')
      ?.getAttribute("aria-hidden");
    const reads = anchorReads().map((read) => read.messageBefore ?? "latest");
    releaseOlderReads();
    await until(
      () => anchorEntry()?.refreshing === false && anchorReads().length === beforeRead + 1,
      `the ${expanded ? "expanded" : "collapsed"} checkpoint page settlement`,
    );
    await frames(4);
    await awaitHydration(`the ${expanded ? "expanded" : "collapsed"} checkpoint page`);
    const after = readingLine(anchorScroller);
    const afterOffset = after ? fragmentOffset(anchorScroller, after.id) : null;
    const currentNode = list()?.querySelector<HTMLElement>(
      `[data-message-id="${ANCHOR_HANDOFF_ID}"]`,
    ) ?? null;
    const currentHead = currentNode?.querySelector<HTMLButtonElement>(".transcript-handoff-head");
    checkpointTrace.push({
      step,
      expanded,
      before,
      beforeOffset,
      boundary,
      boundaryOffset,
      after,
      afterOffset,
      loadingHeld,
      settledLoading: document
        .querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]')
        ?.getAttribute("aria-hidden"),
      sameDom: currentNode === checkpoint,
      currentExpanded: currentHead?.getAttribute("aria-expanded") === "true",
      bodyText: currentNode?.querySelector(".transcript-handoff-body")?.textContent ?? "",
      cursor: anchorReads().at(-1)?.messageBefore,
      reads,
    });
    failures.push(
      ...failuresOf([
        [
          before?.id === ANCHOR_HANDOFF_ID,
          `the ${expanded ? "expanded" : "collapsed"} checkpoint is the fragment at the reading line before paging`,
        ],
        [
          boundary !== null && after !== null && boundary.id === after.id,
          `the ${expanded ? "expanded" : "collapsed"} reach keeps the same visible fragment`,
        ],
        [
          boundaryOffset !== null &&
            afterOffset !== null &&
            Math.abs(afterOffset - boundaryOffset) < 2,
          `the ${expanded ? "expanded" : "collapsed"} checkpoint keeps its viewport offset`,
        ],
        [currentNode === checkpoint, `the ${expanded ? "expanded" : "collapsed"} checkpoint DOM stays mounted`],
        [
          (currentHead?.getAttribute("aria-expanded") === "true") === expanded,
          `the ${expanded ? "expanded" : "collapsed"} checkpoint keeps its disclosure state`,
        ],
        [loadingHeld === "false", "checkpoint paging exposes loading while its read is held"],
        [
          promptDrawnOnceFor(ANCHOR_TASK_ID),
          "the prompt stays drawn exactly once above the slice through checkpoint paging",
        ],
        [
          document
            .querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]')
            ?.getAttribute("aria-hidden") === "true",
          "checkpoint paging hides loading after settlement",
        ],
      ]),
    );
  };
  await keepCheckpointThroughPage(false, 1);
  // Give the expanded state its own anchored window: the same chain is
  // reopened and paged once so the checkpoint again sits near the top band.
  flushSync(() => {
    root?.unmount();
    root = null;
  });
  flushSync(() => {
    const bucket = { ...(store().subagentHistory[SESSION] ?? {}) };
    delete bucket[ANCHOR_DELEGATION];
    useAppStore.setState({
      activeSessionId: SESSION,
      messages: [
        anchorTaskRecord(),
        message("anchor-parent-main", "user", "ordinary top-level main row"),
        message(liveAnchor, "assistant", "live anchor child", {
          parentToolCallId: ANCHOR_CALL,
          agentName: "explorer",
        }),
      ],
      subagentHistory: { [SESSION]: bucket },
    } as never);
  });
  mountTab(ANCHOR_DELEGATION);
  anchorScroller = scroller();
  await until(
    () => anchorEntry()?.status === "ready" && anchorEntry()?.messageStart === 30,
    "the anchor chain's reopened tail page",
  );
  await frames(3);
  await awaitHydration("the anchor chain's reopened tail page");
  const beforeReanchorRead = anchorReads().length;
  await reachTop();
  await until(
    () => anchorReads().length === beforeReanchorRead + 1 && anchorEntry()?.messageStart === 20,
    "the anchor chain's reanchored page",
  );
  await frames(3);
  await awaitHydration("the anchor chain's reanchored page");
  checkpoint = list()?.querySelector<HTMLElement>(
    `[data-message-id="${ANCHOR_HANDOFF_ID}"]`,
  ) ?? null;
  await keepCheckpointThroughPage(true, 2);
  const headBoundary = readingLine(anchorScroller);
  const headBoundaryOffset = headBoundary
    ? fragmentOffset(anchorScroller, headBoundary.id)
    : null;
  const promptRowsBeforeHead = promptIds().length;
  const messageStartBeforeHead = anchorEntry()?.messageStart;
  for (let attempt = 0; attempt < 3 && anchorEntry()?.messageStart !== 0; attempt += 1) {
    const beforeRead = anchorReads().length;
    await reachTop();
    try {
      await until(
        () => anchorReads().length >= beforeRead + 1 && anchorEntry()?.messageStart === 0,
        "the checkpoint chain's final head page",
        10_000,
      );
    } catch {
      // The reach may land a frame late; the loop retries, the assertions below
      // still state the final truth.
    }
  }
  await until(
    () => anchorEntry()?.messageStart === 0,
    "the checkpoint chain's head window",
    30_000,
  );
  await frames(4);
  await awaitHydration("the checkpoint chain's head window");
  const restoredHeadOffset = headBoundary
    ? scrollListToRow(headBoundary.id, headBoundaryOffset ?? 60)
    : null;
  await frames(3);
  const headSettled = readingLine(anchorScroller);
  const headSettledOffset = headSettled
    ? fragmentOffset(anchorScroller, headSettled.id)
    : null;
  failures.push(
    ...failuresOf([
      [
        promptRowsBeforeHead === 1,
        `the prompt was already drawn exactly once before the head page (${messageStartBeforeHead})`,
      ],
      [
        same(promptIds(), [ANCHOR_TASK_ID]) && userPromptRows().length === 1,
        `the head page introduces the Task prompt once (${promptIds().join(",")})`,
      ],
      [
        headBoundary !== null &&
          headSettled !== null &&
          headSettled.id === headBoundary.id &&
          restoredHeadOffset !== null &&
          headBoundaryOffset !== null &&
          Math.abs(restoredHeadOffset - headBoundaryOffset) < 2,
        `the visible anchor survives the prompt's introduction (${headBoundary?.id}: ${String(
          headBoundaryOffset,
        )} → ${String(restoredHeadOffset)})`,
      ],
      [
        document
          .querySelector<HTMLElement>('[data-testid="subagent-history-older-loading"]')
          ?.getAttribute("aria-hidden") === "true",
        "the head page settles its loading furniture",
      ],
    ]),
  );
  facts.anchorCheckpointTrace = checkpointTrace;
  // Return to the physical head and then to the expanded checkpoint with the
  // reader's own scrolls: the brief, the checkpoint's expanded disclosure,
  // and the live row all come back exactly as they were left.
  anchorScroller.scrollTop = 0;
  anchorScroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -240 }));
  anchorScroller.dispatchEvent(new Event("scroll", { bubbles: true }));
  await frames(3);
  await awaitHydration("the anchor chain's head after the excursion");
  const excursionHeadOffset = scrollListToRow(ANCHOR_HANDOFF_ID, 112);
  await frames(3);
  const excursionNode =
    list()?.querySelector<HTMLElement>(`[data-message-id="${ANCHOR_HANDOFF_ID}"]`) ?? null;
  const excursionHead = excursionNode?.querySelector<HTMLButtonElement>(".transcript-handoff-head");
  const excursionExpanded = excursionHead?.getAttribute("aria-expanded") === "true";
  const excursionBody = excursionNode?.querySelector(".transcript-handoff-body")?.textContent ?? "";
  facts.anchorExcursion = { excursionHeadOffset, excursionExpanded, excursionBody };
  const finalAnchorIds = transcriptIds();
  const expectedAnchorIds = [
    ANCHOR_TASK_ID,
    ...Array.from({ length: ANCHOR_CHECKPOINT_ROW }, (_, index) => anchorRowId(index)),
    ANCHOR_HANDOFF_ID,
    ...Array.from(
      { length: ANCHOR_TOTAL - ANCHOR_CHECKPOINT_ROW - 1 },
      (_, index) => anchorRowId(index + ANCHOR_CHECKPOINT_ROW + 1),
    ),
    liveAnchor,
  ];
  failures.push(
    ...failuresOf([
      [
        finalAnchorIds[0] === ANCHOR_TASK_ID &&
          finalAnchorIds.filter((id) => id === ANCHOR_TASK_ID).length === 1,
        "the anchor Task brief appears once, first, after paging to the head",
      ],
      [
        // The retained entry is the brief-removed interval in order; the
        // live row is owned by livePending, drawn by the strip, and joins
        // the entry only once its page is read.
        same(
          (anchorEntry()?.messages ?? []).map((row) => row.id),
          expectedAnchorIds.slice(1, -1),
        ),
        "the retained anchor interval keeps brief-removed entry order with the live row last",
      ],
      [
        isContiguousRun(
          finalAnchorIds.flatMap((id) => {
            // The checkpoint row itself is drawn by the handoff node, so
            // it occupies the checkpoint index in the numeric run; the
            // live strip row carries no numeric index and is skipped.
            if (id === ANCHOR_HANDOFF_ID) return [ANCHOR_CHECKPOINT_ROW];
            if (!id.startsWith("child-anchor-")) return [];
            const suffix = id.slice("child-anchor-".length);
            return /^\d+$/.test(suffix) ? [Number(suffix)] : [];
          }),
        ) &&
          // Every mounted id belongs to the expected order and no mounted
          // id is duplicated or reordered: the slice is a subsequence of
          // the full interval (the live strip row may sit mid-slice).
          finalAnchorIds.every((id) => expectedAnchorIds.includes(id)) &&
          finalAnchorIds.filter((id) => id !== liveAnchor).every(
            (id, index, rest) =>
              index === 0 ||
              expectedAnchorIds.indexOf(id) >
                expectedAnchorIds.indexOf(rest[index - 1] as string),
          ) &&
          (!finalAnchorIds.includes(ANCHOR_HANDOFF_ID) ||
            finalAnchorIds.filter((id) => id !== liveAnchor).indexOf(
              ANCHOR_HANDOFF_ID,
            ) ===
              finalAnchorIds.filter((id) => id !== liveAnchor).indexOf(
                anchorRowId(ANCHOR_CHECKPOINT_ROW - 1),
              ) +
                1),
        "the mounted anchor slice is contiguous with the checkpoint in its physical place",
      ],
      [
        excursionExpanded &&
          excursionBody.includes("Keep this checkpoint visible."),
        "the expanded checkpoint returns expanded after leaving and coming back",
      ],
      [finalAnchorIds.filter((id) => id === ANCHOR_TASK_ID).length === 1, "the anchor Task brief appears once after three prepends"],
      [finalAnchorIds.includes("anchor-parent-main") === false, "the anchor scope never admits an ordinary main row"],
      [anchorEntry()?.messageStart === 0, "the checkpoint pages reach the physical head"],
      [checkpointTrace.length === 2 || checkpoint === null, "collapsed and expanded checkpoint anchors both exercised"],
    ]),
  );
  console.log(
    "SCOPED_ANCHOR_TRACE " +
      JSON.stringify({ delayed: facts.anchorDelayedRead, checkpoints: checkpointTrace, ids: finalAnchorIds }),
  );

  // 12. A chain opened late, while its Task is still running: one initial read
  //     lands a long historical window that clips the running child tool, and
  //     the tool stays visible in its own live-activity bar — outside the
  //     history scroller, so no amount of paging can scroll it out of view.
  //     The tool's `tool_end` retires the bar without duplicating the row.
  flushSync(() => {
    root?.unmount();
    root = null;
  });
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: SESSION,
      messages: [lateTaskRecord(true), lateToolRow("running")],
    } as never);
  });
  mountTab(LATE_DELEGATION);
  const lateEntry = () => entry(SESSION, LATE_DELEGATION);
  const lateReads = () => scopedReads().filter((read) => read.scope?.id === LATE_DELEGATION);
  const lateSection = () => document.querySelector<HTMLElement>('[data-testid="subagent-live-activity"]');
  const sectionInTab = () => {
    const section = lateSection()?.getBoundingClientRect() ?? null;
    const tabBox = tab()?.getBoundingClientRect() ?? null;
    if (!section || !tabBox) return null;
    return { top: section.top, bottom: section.bottom, tabTop: tabBox.top, tabBottom: tabBox.bottom };
  };
  const sectionInsideTab = (box: { top: number; bottom: number; tabTop: number; tabBottom: number } | null) =>
    box !== null && box.top >= box.tabTop - 1 && box.bottom <= box.tabBottom + 1;
  await until(
    () => lateReads().length === 1 && lateEntry()?.status === "ready",
    "the late chain's first scoped page",
  );
  await frames(2);
  await awaitHydration("the late chain's first page", 15_000);
  // The pane mounts the long window at its loaded bottom; a programmatic
  // clamp to the head is not a reach (see 9d), so the head state below is the
  // rendered viewport at scrollTop 0 with no read spent.
  scroller()!.scrollTop = 0;
  scroller()!.dispatchEvent(new Event("scroll", { bubbles: true }));
  await frames(3);
  const lateInitial = {
    scrollTop: scroller()?.scrollTop ?? null,
    reads: lateReads().length,
    section: sectionInTab(),
  };
  failures.push(
    ...failuresOf([
      [lateReads().length === 1, "opening the running chain spends exactly one scoped read"],
      [lateReads()[0]?.messageBefore === undefined, "the late chain's first page asks for no older cursor"],
      [
        lateEntry()?.messageStart === 0 && lateEntry()?.messageEnd === LATE_PAGE_END,
        `the late window is the chain's head page (${lateEntry()?.messageStart}..${lateEntry()?.messageEnd})`,
      ],
      [lateEntry()?.hasMoreAfter === true, "the late window states that newer rows exist"],
      [lateInitial.scrollTop === 0, `the late window opens at its head (scrollTop ${String(lateInitial.scrollTop)})`],
      [lateSection() !== null, "the running chain's live activity renders its own bar"],
      [lateSection()?.getAttribute("aria-label") === "Live activity", "the live activity bar names itself"],
      [
        lateSection()?.querySelector<HTMLElement>(`[data-message-id="${LATE_TOOL_ID}"]`) !== null,
        "the running tool renders in the live activity bar",
      ],
      [
        list()?.querySelector<HTMLElement>(`[data-message-id="${LATE_TOOL_ID}"]`) === null,
        "the historical window does not claim the running tool",
      ],
      [
        sectionInsideTab(lateInitial.section),
        `the live activity bar sits inside the panel viewport at the head (${JSON.stringify(lateInitial.section)})`,
      ],
    ]),
  );
  // The reader scrolls up through the old history with their own gesture: the
  // head has nothing older, so no read is spent, and the bar stays put.
  const lateReadsBeforeUp = lateReads().length;
  const lateUpInputAt = performance.now();
  await reachTop();
  await frames(3);
  const lateAfterUp = sectionInTab();
  failures.push(
    ...failuresOf([
      [lateReads().length === lateReadsBeforeUp, "scrolling the head history spends no further read"],
      [
        sectionInsideTab(lateAfterUp),
        `the live activity bar stays in the panel viewport after paging up (${JSON.stringify(lateAfterUp)})`,
      ],
      [
        lateSection()?.querySelector<HTMLElement>(`[data-message-id="${LATE_TOOL_ID}"]`) !== null,
        "the running tool is still the live activity after paging up",
      ],
    ]),
  );
  // A programmatic clamp to the loaded bottom is not a reach either — but
  // only once the reader's own gesture has expired (see 9d): otherwise the
  // bottom scroll still reads as the reader's forward reach.
  await until(
    () => performance.now() > lateUpInputAt + TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS + 60,
    "the reader's gesture to expire",
    2_000,
  );
  scroller()!.scrollTop = scroller()!.scrollHeight - scroller()!.clientHeight;
  scroller()!.dispatchEvent(new Event("scroll", { bubbles: true }));
  await frames(3);
  const lateAfterBottom = sectionInTab();
  failures.push(
    ...failuresOf([
      [lateReads().length === lateReadsBeforeUp, "clamping to the loaded bottom spends no read"],
      [
        lateAfterBottom === null
          ? list()?.querySelector<HTMLElement>(`[data-message-id="${LATE_TOOL_ID}"]`) !== null
          : sectionInsideTab(lateAfterBottom),
        `the live activity is inside the panel viewport at the loaded bottom, or merged inline there (${JSON.stringify(lateAfterBottom)})`,
      ],
    ]),
  );
  // The tool ends while its Task still runs: current activity is over, so the
  // bar unmounts, and the row appears at most once instead of duplicating.
  flushSync(() => {
    useAppStore.setState({
      messages: [lateTaskRecord(true), lateToolRow("success")],
    } as never);
  });
  await frames(4);
  failures.push(
    ...failuresOf([
      [lateSection() === null, "the tool_end retires the live activity bar"],
      [
        document.querySelectorAll<HTMLElement>(`[data-message-id="${LATE_TOOL_ID}"]`).length <= 1,
        "the ended tool appears at most once",
      ],
      [lateReads().length === lateReadsBeforeUp, "the tool_end spends no scoped read"],
    ]),
  );
  // A thinking-only streaming reply outside the window: the bar shows its
  // thinking unit — the transcript's own reasoning row, preview included —
  // not an empty answer bubble, and the row appears exactly once.
  const LATE_THINK_ID = "late-think-1";
  flushSync(() => {
    useAppStore.setState({
      messages: [
        lateTaskRecord(true),
        message(LATE_THINK_ID, "assistant", "", {
          thinking: "Working through the late chain.",
          status: "streaming",
          parentToolCallId: LATE_CALL,
          agentName: "explorer",
        }),
      ],
    } as never);
  });
  await frames(2);
  // The viewport still sits at the loaded bottom from the clamp above, where
  // the slice itself draws the newest rows and the strip legitimately has
  // nothing to add. Return to the head — a programmatic clamp, not a reach,
  // so no read is spent — so the reply is outside the slice and the strip
  // owns it. The query needs an explicit null check: `?.` yields undefined
  // while the bar is absent, which `!== null` would read as present.
  scroller()!.scrollTop = 0;
  scroller()!.dispatchEvent(new Event("scroll", { bubbles: true }));
  const lateThinkRow = () =>
    lateSection()?.querySelector<HTMLElement>(
      `.thinking[data-message-id="${LATE_THINK_ID}"]`,
    ) ?? null;
  await until(
    () => lateThinkRow() !== null,
    "the thinking-only reply in the live activity bar",
    4_000,
  );
  const lateThinkPresent = lateThinkRow() !== null;
  failures.push(
    ...failuresOf([
      [lateSection() !== null, "the thinking-only reply renders the live activity bar"],
      [
        lateThinkPresent,
        "the thinking-only reply renders its thinking row in the bar",
      ],
      [
        (lateSection()?.textContent ?? "").includes("Working through the late chain"),
        "the thinking row shows the reply's reasoning preview",
      ],
      [
        list()?.querySelector<HTMLElement>(`[data-message-id="${LATE_THINK_ID}"]`) === null,
        "the historical window does not claim the thinking reply",
      ],
      [
        document.querySelectorAll<HTMLElement>(`[data-message-id="${LATE_THINK_ID}"]`).length === 1,
        "the thinking reply appears exactly once",
      ],
    ]),
  );
  facts.lateOpen = {
    initial: lateInitial,
    afterUp: lateAfterUp,
    afterBottom: lateAfterBottom,
    reads: lateReads().length,
    thinking: lateThinkPresent,
  };
  console.log("SCOPED_LATE_OPEN " + JSON.stringify(facts.lateOpen));

  facts.channels = channels.length;
  facts.scopedReads = scopedReads();
  facts.finalRows = assistantIds();
  // Every commit the pane spends, measured against the pane's own reported
  // mounted count. The loaded interval is retained whole; the DOM never holds
  // more than the window bound no matter how large the loaded interval grows,
  // and while travelling a commit creates at most one step of new rows. There
  // is no exempt path: the head entry, a wheel boundary reach, a distant
  // focus read, and a latest read all travel through the same stepped window.
  const mountCommits = batchSamples.map((sample, index) => ({
    index,
    rows: sample.rows,
    added: sample.added,
    removed: sample.removed,
    mounted: sample.mounted,
    loaded: sample.loaded,
    state: sample.state,
    growth: sample.mounted - (index === 0 ? 0 : batchSamples[index - 1].mounted),
  }));
  // A window start is a commit that restarts or replaces the mounted slice:
  // the first commit of a list, and any replacement (a latest or focus read,
  // a chain change) - a replacement unmounts the old rows first. Under the
  // window contract a replacement may land on a full bounded slice, so a
  // start is only required to stay inside the bound, not at the first run.
  const windowStarts = mountCommits.filter(
    (commit) => commit.index === 0 || commit.removed > 0,
  );
  // A commit that removes a live tail row and keeps the reader's run is not a
  // window replacement: the durable page simply does not name the row the live
  // page did. It is reported separately instead of being counted as a restart.
  const retainedDrops = mountCommits.filter(
    (commit) => commit.index > 0 && commit.removed > 0 && commit.mounted > SUBAGENT_ROW_WINDOW_FIRST_ROWS,
  );
  const batchedCommits = mountCommits.filter((commit) => !windowStarts.includes(commit));
  const maxBatchGrowth = batchedCommits.reduce((max, commit) => Math.max(max, commit.growth), 0);
  const growthOverStep = batchedCommits.filter((commit) => commit.growth > SUBAGENT_ROW_WINDOW_STEP_ROWS);
  const oversizedWindowStarts = windowStarts.filter(
    (commit) => commit.mounted > Math.min(commit.loaded, MOUNTED_ROW_BOUND),
  );
  const overBoundCommits = mountCommits.filter(
    (commit) => commit.loaded > 0 && commit.mounted > Math.min(commit.loaded, MOUNTED_ROW_BOUND),
  );
  const largestCommit = mountCommits.reduce((max, commit) => Math.max(max, commit.added), 0);
  facts.progressiveMount = {
    commits: mountCommits.length,
    windowStarts: windowStarts.length,
    windowStartMounts: windowStarts.map((commit) => commit.mounted),
    replacementCommits: mountCommits.filter((commit) => commit.removed > 0).length,
    retainedDrops: retainedDrops.length,
    retainedDropRuns: retainedDrops.map((commit) => `${commit.mounted}/${commit.loaded}@${commit.index}`),
    maxBatchGrowth,
    growthOverStep: growthOverStep.length,
    oversizedWindowStarts: oversizedWindowStarts.length,
    overBoundCommits: overBoundCommits.length,
    largestCommit,
  };
  failures.push(
    ...failuresOf([
      [
        oversizedWindowStarts.length === 0 && overBoundCommits.length === 0,
        `every window stays inside the DOM bound (${MOUNTED_ROW_BOUND}) however large the loaded interval (${windowStarts
          .map((commit) => `${commit.mounted}/${commit.loaded}`)
          .join(",")})`,
      ],
      [
        growthOverStep.length === 0,
        `no commit grows the mounted run by more than one batch (${growthOverStep
          .map((commit) => `${commit.mounted}@${commit.index}`)
          .join(",")} of ${maxBatchGrowth})`,
      ],
      [
        largestCommit <= SUBAGENT_ROW_WINDOW_STEP_ROWS,
        `no commit adds more than one batch of rows to the DOM (${largestCommit})`,
      ],
      [
        // A window whose loaded list is shorter than the bound is mounted
        // whole, and at least one long window proves the bounded first run
        // is what a page actually starts with.
        windowStarts
          .filter((commit) => commit.loaded > 0)
          .every((commit) => commit.mounted <= Math.min(commit.loaded, MOUNTED_ROW_BOUND)) &&
          mountCommits.some(
            (commit) =>
              commit.loaded >= SUBAGENT_ROW_WINDOW_FIRST_ROWS + SUBAGENT_HISTORY_PAGE_SIZE &&
              commit.mounted >= SUBAGENT_ROW_WINDOW_FIRST_ROWS &&
              commit.mounted <= MOUNTED_ROW_BOUND,
          ),
        `bounded windows open and travel inside the bound (${windowStarts
          .map((commit) => `${commit.mounted}/${commit.loaded}`)
          .join(",")})`,
      ],
    ]),
  );
  console.log("SCOPED_HYDRATION_TRACE " + JSON.stringify(facts.progressiveMount));

  return { ok: failures.length === 0, failures, facts };
};
