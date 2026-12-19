/**
 * A delegate panel bounds its DOM to a window slice of the loaded rows.
 *
 * The panel's *data* is unchanged: apply a page, project the entry's
 * messages, build the transcript, and flatten it. What changed is the commit
 * shape: the first commit mounts a bounded slice near the tail (plus the
 * turn's prompt as its own row), and every loaded record stays reachable by
 * travelling the window - nothing is dropped from the loaded interval, and
 * nothing beyond the slice is mounted.
 *
 * SSR renders exactly one commit with no scroll geometry, so a long window's
 * markup is that bounded tail slice. The projection cases drive the same
 * pure window the pane drives, so the rows the markup does not show are
 * asserted through the slices they land in rather than by pretending the
 * first commit is the finished list.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: "2026-10-13T00:00:00.000Z", ...extra };
}

function taskRecord() {
  return message("call-1-row", "tool", "", {
    toolName: "Task",
    toolCallId: "call-1",
    toolStatus: "success",
    toolArgs: { agent: "explorer", task: "Investigate the cache" },
    toolResult: { details: { delegationId: "d1", agent: "explorer", status: "completed" } },
  });
}

const childId = (index) => `child-${index}`;

function childAnswer(index, callId = "call-1") {
  return message(childId(index), "assistant", `child row ${index}`, {
    parentToolCallId: callId,
    agentName: "explorer",
    status: "complete",
  });
}

function pageEntry({
  count,
  start,
  callId = "call-1",
  runs = [],
  hasMoreBefore = true,
  prefix = "child",
} = {}) {
  const messages = Array.from({ length: count }, (_, offset) => {
    const index = start + offset;
    return prefix === "child"
      ? childAnswer(index, callId)
      : message(`${prefix}-${index}`, "assistant", `row ${index}`, {
          parentToolCallId: callId,
          agentName: "explorer",
          status: "complete",
        });
  });
  return {
    sessionId: "s1",
    tabKey: "d1",
    canonicalId: "d1",
    aliases: ["d1"],
    status: "ready",
    messages,
    context: [taskRecord()],
    runs,
    pages: [
      {
        start,
        end: start + count,
        ids: messages.map((row) => row.id),
        hasMoreBefore,
        hasMoreAfter: false,
      },
    ],
    messageStart: start,
    messageEnd: start + count,
    messageCount: 5000,
    hasMoreBefore,
    hasMoreAfter: false,
    finalized: true,
    refreshing: false,
    focus: null,
    scoped: true,
    touched: 1,
  };
}

async function setup() {
  const vite = await createServer({
    root, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: flattenCatalog(catalogs.en) } },
  });
  const { SubagentTranscriptTab } = await vite.ssrLoadModule(
    "/src/components/workpanel/SubagentTranscriptTab.tsx",
  );
  const { SlotSessionProvider } = await vite.ssrLoadModule(
    "/src/plugins/renderer-slots/use-slots.tsx",
  );
  const hydration = await vite.ssrLoadModule("/src/lib/subagent-hydration.ts");
  const rowWindow = await vite.ssrLoadModule("/src/lib/subagent-row-window.ts");
  const {
    applySubagentHistoryPage,
    createSubagentHistoryEntry,
    subagentHistoryTranscript,
  } = await vite.ssrLoadModule("/src/lib/subagent-history.ts");
  const { useAppStore } = await vite.ssrLoadModule("/src/stores/app-store.ts");
  const render = (delegationId = "d1") =>
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          SlotSessionProvider,
          { sessionId: "s1" },
          createElement(SubagentTranscriptTab, { delegationId }),
        ),
      ),
    );
  return {
    vite,
    render,
    useAppStore,
    hydration,
    rowWindow,
    applySubagentHistoryPage,
    createSubagentHistoryEntry,
    subagentHistoryTranscript,
  };
}

function renderedMessageIds(html) {
  return Array.from(html.matchAll(/data-message-id="([^"]+)"/g), (match) => match[1]);
}

const hydrationState = (html) => (html.match(/data-hydration-state="([^"]+)"/) ?? [])[1] ?? null;

function seed(store, entries) {
  const subagentHistory = {};
  for (const entry of entries) {
    subagentHistory[entry.sessionId] ??= {};
    subagentHistory[entry.sessionId][entry.tabKey] = entry;
  }
  Object.assign(store.getInitialState(), {
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages: [],
    subagentHistory,
    agentStatuses: {},
    runningSessions: {},
    settings: { enterToSend: true },
  });
}

/** Flatten the unit projection the component mounts from these turns. */
function unitsOf(turns, hydration) {
  return hydration.buildSubagentTranscriptUnits(turns);
}

const idsOf = (rows) => rows.map((row) => row.messageId);

const hydrationAttr = (html, name) =>
  (html.match(new RegExp(`${name}="([^"]+)"`)) ?? [])[1] ?? null;

/** Uniform-height window for a unit list at a scroll offset. */
function windowAt(rowWindow, units, scrollTop, viewportHeight = 600) {
  const keys = units.map((unit) => unit.key);
  const promptKeys = new Set(units.filter((unit) => unit.kind === "prompt").map((unit) => unit.key));
  return rowWindow.computeSubagentRowWindow({
    keys,
    promptKeys,
    measuredHeights: new Map(keys.map((key) => [key, 50])),
    scrollTop,
    viewportHeight,
  });
}

const NO_HEIGHTS = new Map();

test("a long scoped window mounts a bounded run near the tail first", async () => {
  const { vite, render, useAppStore, rowWindow } = await setup();
  try {
    const entry = pageEntry({ count: 500, start: 2500 });
    seed(useAppStore, [entry]);
    const html = render();
    const ids = renderedMessageIds(html);
    assert.equal(
      hydrationState(html),
      "ready",
      "the first commit's bounded slice is settled; unmounted loaded rows are spacers, not pending work",
    );
    assert.equal(hydrationAttr(html, "data-hydration-loaded"), "501", "every loaded row is retained");
    assert.equal(
      hydrationAttr(html, "data-hydration-mounted"),
      String(rowWindow.SUBAGENT_ROW_WINDOW_FIRST_ROWS + 1),
      "the first commit mounts the bounded tail run plus its turn's separate prompt",
    );
    assert.equal(ids.length, rowWindow.SUBAGENT_ROW_WINDOW_FIRST_ROWS + 1);
    assert.deepEqual(
      ids,
      [
        "call-1-row",
        ...entry.messages.slice(-rowWindow.SUBAGENT_ROW_WINDOW_FIRST_ROWS).map((row) => row.id),
      ],
      "the prompt mounts once at its real position, ahead of the newest rows actually drawn",
    );
    assert.ok(ids.includes(childId(2999)), "the tail row the reader opens on is drawn");
    assert.ok(!ids.includes(childId(2500)), "the window's head is spacer height, not DOM");
    assert.match(html, /Investigate the cache/, "the prompt mounts with its first visible child");
  } finally {
    await vite.close();
  }
});

test("a window that fits the first batch mounts whole and says it is ready", async () => {
  const { vite, render, useAppStore, rowWindow } = await setup();
  try {
    const entry = pageEntry({ count: 8, start: 10, hasMoreBefore: false });
    seed(useAppStore, [entry]);
    const html = render();
    assert.equal(hydrationState(html), "ready", "a short window has no batches to spend");
    assert.deepEqual(
      renderedMessageIds(html),
      ["call-1-row", ...entry.messages.map((row) => row.id)],
      "every row of a short window is in the first commit, prompt at its run head",
    );
    assert.ok(rowWindow.SUBAGENT_ROW_WINDOW_FIRST_ROWS > 8, "the short window is inside one run");
  } finally {
    await vite.close();
  }
});

test("every loaded row stays reachable in true order through bounded slices", async () => {
  const { vite, render, useAppStore, hydration, rowWindow, subagentHistoryTranscript } = await setup();
  try {
    const entry = pageEntry({ count: 500, start: 2500 });
    seed(useAppStore, [entry]);
    const html = render();
    const firstIds = renderedMessageIds(html);
    const transcript = subagentHistoryTranscript(entry, [], "d1");
    const units = unitsOf(transcript.turns, hydration);
    assert.equal(units.length, 501, "the projection is the prompt plus every loaded row");
    assert.deepEqual(
      firstIds,
      ["call-1-row", ...entry.messages.slice(-rowWindow.SUBAGENT_ROW_WINDOW_FIRST_ROWS).map((row) => row.id)],
      "the markup is the bounded tail slice, not the whole page",
    );
    for (const index of [0, 1, 250, 500]) {
      const win = windowAt(rowWindow, units, index * 50);
      assert.ok(index >= win.start && index < win.end, `unit ${index} is mountable`);
      assert.ok(win.end - win.start <= rowWindow.SUBAGENT_ROW_WINDOW_MAX_ROWS, "the slice stays bounded");
    }
    const head = windowAt(rowWindow, units, 0);
    assert.equal(head.start, 0, "the head slice starts at the prompt itself");
    assert.equal(units[head.start].kind, "prompt");
    const tail = windowAt(rowWindow, units, 500 * 50);
    assert.equal(tail.end, units.length, "the tail slice ends at the newest row");
    assert.equal(tail.promptIndex, 0, "a mid-turn tail owes its prompt separately, never by widening");
  } finally {
    await vite.close();
  }
});

test("an older page is revealed under the rows the reader already had", async () => {
  const {
    vite,
    render,
    useAppStore,
    hydration,
    applySubagentHistoryPage,
    createSubagentHistoryEntry,
    subagentHistoryTranscript,
    rowWindow,
  } = await setup();
  try {
    let entry = pageEntry({ count: 500, start: 2500 });
    entry = applySubagentHistoryPage(
      createSubagentHistoryEntry("s1", "d1", 1),
      {
        id: "s1",
        title: "fixture",
        messages: entry.messages,
        messageStart: 2500,
        messageEnd: 3000,
        messageCount: 5000,
        hasMoreBefore: true,
        hasMoreAfter: false,
        historyScope: { kind: "delegation", id: "d1" },
        historyContext: [taskRecord()],
      },
      "initial",
      1,
    );
    seed(useAppStore, [entry]);
    render();

    const older = pageEntry({ count: 500, start: 2000 });
    entry = applySubagentHistoryPage(
      entry,
      {
        id: "s1",
        title: "fixture",
        messages: older.messages,
        messageStart: 2000,
        messageEnd: 2500,
        messageCount: 5000,
        hasMoreBefore: true,
        hasMoreAfter: false,
        historyScope: { kind: "delegation", id: "d1" },
        historyContext: [taskRecord()],
      },
      "before",
      2,
    );
    const transcript = subagentHistoryTranscript(entry, [], "d1");
    const units = unitsOf(transcript.turns, hydration);
    assert.equal(units.length, 1001, "the window keeps both pages under one prompt");
    assert.deepEqual(
      idsOf(units).slice(0, 3),
      ["call-1-row", childId(2000), childId(2001)],
      "the prompt heads the projection and the older page sits behind it",
    );

    // Growth is classified by identity: the reader's slice shifts by the
    // prepended page's width, so no row they were reading is dropped, and a
    // target at the new head still reaches the oldest loaded row.
    const change = hydration.classifySubagentRowChange(
      entry.messages.slice(500).map((row) => `answer-${row.id}`),
      entry.messages.map((row) => `answer-${row.id}`),
    );
    assert.equal(change.kind, "growth");
    assert.equal(change.hiddenAbove, 500, "the older page landed above the reader's rows");
    const head = windowAt(rowWindow, units, 0);
    assert.equal(head.start, 0);
    assert.deepEqual(idsOf(units).slice(0, 2), ["call-1-row", childId(2000)]);
    const mid = windowAt(rowWindow, units, 600 * 50);
    assert.ok(mid.start <= 600 && mid.end > 600, "the reader's page stays reachable after the prepend");
    assert.equal(mid.promptIndex, 0, "the prompt is owed separately from its real position");
    assert.ok(mid.end - mid.start <= rowWindow.SUBAGENT_ROW_WINDOW_MAX_ROWS, "the slice stays bounded");
  } finally {
    await vite.close();
  }
});

test("a search hit is reached by a bounded focus window, never by one unbounded reveal", async () => {
  const { vite, hydration, rowWindow } = await setup();
  try {
    const units = Array.from({ length: 500 }, (_, index) => ({
      kind: "answer",
      key: `answer-${childId(index)}`,
      messageId: childId(index),
    }));
    const target = childId(250);
    const index = units.findIndex((unit) => unit.messageId === target);
    const keys = units.map((unit) => unit.key);
    const tail = rowWindow.computeSubagentRowWindow({
      keys,
      measuredHeights: NO_HEIGHTS,
      scrollTop: 0,
      viewportHeight: 0,
      pinnedToTail: true,
    });
    assert.ok(index < tail.start || index >= tail.end, "the hit starts outside the tail slice");
    const focus = rowWindow.computeSubagentRowWindow({
      keys,
      measuredHeights: new Map(keys.map((key) => [key, 50])),
      scrollTop: 0,
      viewportHeight: 600,
      focusIndex: index,
    });
    assert.ok(index >= focus.start && index < focus.end, "the hit is inside the focus slice");
    assert.ok(focus.end - focus.start <= rowWindow.SUBAGENT_ROW_WINDOW_MAX_ROWS, "the jump stays bounded");
    assert.ok(focus.end - focus.start < units.length, "reaching the hit does not mount the whole page");
    let current = { start: tail.start, end: tail.end };
    let guard = 0;
    while (current.start !== focus.start || current.end !== focus.end) {
      const next = rowWindow.stepSubagentRowWindow(current, focus, focus.core);
      assert.ok(
        rowWindow.subagentWindowStepCreates(current, next) <= rowWindow.SUBAGENT_ROW_WINDOW_STEP_ROWS,
        "one commit creates at most one step",
      );
      current = next;
      guard += 1;
      assert.ok(guard < 100, "the jump converges");
    }
    assert.equal("revealAll" in hydration, false, "there is no unbounded reveal for a focus to call");
    assert.equal("revealAll" in rowWindow, false);
  } finally {
    await vite.close();
  }
});

test("a reached run head still draws its prompt once, in the same commit as its first child", async () => {
  const { vite, render, useAppStore, hydration } = await setup();
  try {
    const entry = pageEntry({
      count: 8,
      start: 10,
      hasMoreBefore: false,
      runs: [{ callId: "call-1", taskMessageId: "call-1-row", taskIndex: 1, firstChildIndex: 10 }],
    });
    seed(useAppStore, [entry]);
    const html = render();
    assert.equal(hydrationState(html), "ready");
    const ids = renderedMessageIds(html);
    assert.equal(ids[0], "call-1-row", "the run opens with its Task row");
    assert.deepEqual(
      ids.slice(1),
      Array.from({ length: 8 }, (_, offset) => childId(10 + offset)),
      "the prompt keeps its physical position ahead of the run's first child",
    );
    assert.equal(ids.filter((id) => id === "call-1-row").length, 1, "the prompt appears once");
    assert.match(html, /Investigate the cache/);
  } finally {
    await vite.close();
  }
});
