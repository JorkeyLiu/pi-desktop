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

/*
 * The subagent transcript tab footer carries a text-only direct input plus
 * the compact model/reasoning binding (and, while running, the emergency
 * stop). A running chain's input steers; a settled chain's continues. The
 * input is fail-closed: remote/native sessions and sessions without the
 * prompt/steer capability render no field at all.
 */

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: "2026-10-13T00:00:00.000Z", ...extra };
}

function taskMessage(id, callId, delegationId, status, extraDetails = {}) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success",
    toolArgs: { agent: "explorer", task: "Investigate the cache" },
    toolResult: {
      details: {
        delegationId,
        agent: "explorer",
        status,
        startedAt: Date.parse("2026-10-13T00:00:00Z"),
        modelId: "test-model",
        thinkingLevel: "high",
        toolCalls: 1,
        turns: 1,
        ...extraDetails,
      },
    },
  });
}

function childAnswer(id, callId, content) {
  return message(id, "assistant", content, {
    parentToolCallId: callId,
    agentName: "explorer",
    status: "complete",
  });
}

/** A persisted `Task` row the retired direct continuation wrote. */
function userOriginMarker(id, callId, resume, delegationId) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: "success",
    toolArgs: { agent: "explorer", task: "Continue", resume, source: "user" },
    toolResult: {
      details: {
        delegationId,
        agent: "explorer",
        status: "running",
        startedAt: Date.parse("2026-10-13T00:00:01Z"),
        modelId: "test-model",
        thinkingLevel: "high",
        toolCalls: 1,
        turns: 1,
      },
    },
  });
}

async function setup() {
  const vite = await createServer({
    root, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  // Flattened catalogs, matching production (renderer-catalogs): plural
  // units resolve via `t(base, { count })`, never a hardcoded suffix.
  await i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } } });
  const { SubagentTranscriptTab } = await vite.ssrLoadModule(
    "/src/components/workpanel/SubagentTranscriptTab.tsx",
  );
  const { SlotSessionProvider } = await vite.ssrLoadModule(
    "/src/plugins/renderer-slots/use-slots.tsx",
  );
  const { useAppStore } = await vite.ssrLoadModule("/src/stores/app-store.ts");
  const render = (delegationId) =>
    renderToStaticMarkup(
      createElement(I18nextProvider, { i18n },
        createElement(SlotSessionProvider, { sessionId: "s1" },
          createElement(SubagentTranscriptTab, { delegationId }))),
    );
  return { vite, render, useAppStore, t: i18n.t.bind(i18n) };
}

function seed(store, { messages, running, sessions }) {
  // Zustand v5 serves selectors from the initial-state snapshot under SSR
  // (`renderToStaticMarkup`), so fixtures seed through getInitialState. Each
  // test below owns a fresh vite module graph, so seeds never leak across
  // tests.
  Object.assign(store.getInitialState(), {
    activeSessionId: "s1",
    sessions: sessions ?? [{ id: "s1", source: "local", title: "fixture" }],
    messages,
    agentStatuses: running ? { s1: { currentTurnId: "turn-parent" } } : {},
    runningSessions: running ? { s1: true } : {},
    settings: { enterToSend: true },
  });
}

/** The footer surface: the shared composer (steer while running, continue
 * while settled, fail-closed read-only for a remote session) above the
 * read-only model binding; `stop` expects the running child's compact
 * emergency stop in the shared primary-action slot. */
function assertDirectFooter(html, { stop = false, mode = "steer" } = {}) {
  assert.match(html, /data-testid="subagent-panel-footer"/);
  assert.match(html, /class="subagent-transcript-composer"/);
  assert.match(html, /class="subagent-transcript-model-static"/);
  assert.match(html, /test-model/);
  assert.match(html, /Reasoning/i);
  assert.match(html, /high/);
  // The editor is the shared contenteditable composer input, never a
  // textarea.
  assert.doesNotMatch(html, /<textarea\b/i);
  assert.match(html, /class="composer-input"/);
  if (mode === "unavailable") {
    // Fail-closed: the editor is blocked with the reason as its
    // placeholder, and neither primary action renders.
    assert.match(html, /aria-placeholder="Subagent steering is unavailable for remote or native sessions\."/);
    assert.match(html, /aria-readonly="true"/);
    assert.doesNotMatch(html, /class="send-btn"/);
    assert.doesNotMatch(html, /class="stop-btn"/);
  } else if (mode === "steer") {
    assert.match(html, /aria-placeholder="Message the running subagent…"/);
    if (stop) {
      // Running with an empty draft: the primary action is emergency stop.
      assert.doesNotMatch(html, /class="send-btn"/);
      assert.match(html, /class="stop-btn"/);
      assert.match(html, /aria-label="Stop /);
    } else {
      assert.match(html, /class="send-btn"/);
      assert.doesNotMatch(html, /stop-btn/);
    }
  } else {
    assert.match(html, /aria-placeholder="Send a follow-up — continues this subagent…"/);
    assert.match(html, /class="send-btn"/);
    assert.doesNotMatch(html, /stop-btn/);
  }
  assert.doesNotMatch(html, /SubagentStopButton/);
  assert.doesNotMatch(html, /composer-attachment-strip/);
  assert.doesNotMatch(html, /aria-haspopup/);
  assert.doesNotMatch(html, /composer-model-thinking-chevron/);
}

test("a running delegation tab renders a steer input with the emergency stop", async () => {
  const { vite, render, useAppStore } = await setup();
  try {
    seed(useAppStore, {
      messages: [
        taskMessage("t1", "call-1", "d1", "running"),
        childAnswer("a1", "call-1", "working on it"),
      ],
      running: true,
    });
    const html = render("d1");
    // Session/tab identity: the tab resolves the d1 chain in session s1.
    assert.match(html, /data-testid="subagent-transcript-tab"/);
    assert.match(html, /Running/);
    assert.match(html, /data-message-id="a1"/);
    assert.match(html, /working on it/);
    assertDirectFooter(html, { stop: true, mode: "steer" });
    // The stop sits inside the footer, after the model binding: the former
    // composer stop slot, with no composer/input/send restored around it.
    const footerAt = html.indexOf('data-testid="subagent-panel-footer"');
    const stopAt = html.indexOf('class="stop-btn"', footerAt);
    assert.ok(footerAt >= 0 && stopAt > footerAt, "stop control is not inside the tab footer");
  } finally { await vite.close(); }
});

test("a settled delegation tab renders a continue input and no stop", async () => {
  const { vite, render, useAppStore } = await setup();
  try {
    seed(useAppStore, {
      messages: [
        taskMessage("t1", "call-1", "d1", "completed"),
        childAnswer("a1", "call-1", "done"),
      ],
      running: false,
    });
    const html = render("d1");
    assert.match(html, /Completed/);
    assertDirectFooter(html, { mode: "continue" });
  } finally { await vite.close(); }
});

test("a historical user-origin marker still renders as chain history; the live run steers", async () => {
  const { vite, render, useAppStore } = await setup();
  try {
    seed(useAppStore, {
      messages: [
        taskMessage("t1", "call-1", "d1", "completed"),
        childAnswer("a1", "call-1", "done"),
        userOriginMarker("t2", "call-2", "d1", "d2"),
        childAnswer("a2", "call-2", "second run"),
      ],
      running: false,
    });
    const html = render("d1");
    // The chain's later run is reachable from the same tab.
    assert.match(html, /second run/);
    // The later run is still running: steer input plus compact emergency stop.
    assertDirectFooter(html, { stop: true, mode: "steer" });
  } finally { await vite.close(); }
});

test("a remote session renders no direct input (fail-closed local gating)", async () => {
  const { vite, render, useAppStore } = await setup();
  try {
    seed(useAppStore, {
      messages: [
        taskMessage("t1", "call-1", "d1", "running"),
        childAnswer("a1", "call-1", "working on it"),
      ],
      running: true,
      sessions: [{ id: "s1", source: "remote", title: "remote fixture", capabilities: { canPrompt: true, canSteer: true, canStop: true } }],
    });
    const html = render("d1");
    assertDirectFooter(html, { mode: "unavailable" });
  } finally { await vite.close(); }
});
