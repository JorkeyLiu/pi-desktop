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
 * The subagent transcript tab is a read-only view (no user-side send, steer,
 * or continue; the sole exception is the running child's compact emergency
 * stop in the footer). A child's conversation is driven by the parent model's
 * own `Task` / `TaskSteer` / `Task(resume)` / `TaskStop` calls, so the tab
 * ends in a compact model/reasoning footer and renders no input field.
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

function seed(store, { messages, running }) {
  // Zustand v5 serves selectors from the initial-state snapshot under SSR
  // (`renderToStaticMarkup`), so fixtures seed through getInitialState. Each
  // test below owns a fresh vite module graph, so seeds never leak across
  // tests.
  Object.assign(store.getInitialState(), {
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages,
    agentStatuses: running ? { s1: { currentTurnId: "turn-parent" } } : {},
    runningSessions: running ? { s1: true } : {},
    settings: { enterToSend: true },
  });
}

/** The footer surface the tab renders: a compact binding, never a field.
 * `stop` expects the running child's compact emergency stop at its right end. */
function assertCompactFooter(html, { stop = false } = {}) {
  assert.match(html, /data-testid="subagent-panel-footer"/);
  assert.match(html, /class="subagent-transcript-footer"/);
  assert.match(html, /class="subagent-transcript-footer-binding"/);
  assert.match(html, /class="subagent-transcript-model-static"/);
  assert.doesNotMatch(html, /<textarea\b/i);
  assert.doesNotMatch(html, /子智能体由主智能体驱动|input is unavailable/i);
  assert.match(html, /test-model/);
  assert.match(html, /Reasoning/i);
  assert.match(html, /high/);
  // No send control, no image strip, no keyboard activation path. The stop
  // control exists only as the running child's compact emergency stop.
  assert.doesNotMatch(html, /class="send-btn"/);
  if (stop) {
    assert.match(html, /class="stop-btn"/);
    assert.match(html, /aria-label="Stop /);
  } else {
    assert.doesNotMatch(html, /stop-btn/);
  }
  assert.doesNotMatch(html, /SubagentStopButton/);
  assert.doesNotMatch(html, /subagent-transcript-attachments$/m);
  assert.doesNotMatch(html, /aria-haspopup/);
  assert.doesNotMatch(html, /composer-model-thinking-chevron/);
}

test("a running delegation tab renders a compact footer with the emergency stop only", async () => {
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
    assertCompactFooter(html, { stop: true });
    // The stop sits inside the footer, after the model binding: the former
    // composer stop slot, with no composer/input/send restored around it.
    const footerAt = html.indexOf('data-testid="subagent-panel-footer"');
    const stopAt = html.indexOf('class="stop-btn"', footerAt);
    assert.ok(footerAt >= 0 && stopAt > footerAt, "stop control is not inside the tab footer");
  } finally { await vite.close(); }
});

test("a settled delegation keeps the compact footer: no continue control", async () => {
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
    assertCompactFooter(html);
    // The parent model continues a settled chain with `Task(resume)`; the tab
    // never offers that as a user action.
    assert.doesNotMatch(html, /send-btn/);
  } finally { await vite.close(); }
});

test("a historical user-origin marker still renders as chain history and stays read-only", async () => {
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
    // The later run is still running, so the footer carries its compact
    // emergency stop; read-only means no input/send/resume, not no stop.
    assertCompactFooter(html, { stop: true });
  } finally { await vite.close(); }
});
