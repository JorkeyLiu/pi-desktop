/**
 * A delegate's explicit termination in its own transcript.
 *
 * The runtime persists a termination that actually ended the run as a
 * `SubagentTerminate` tool row whose result records `terminated: true`. That
 * row must not present as an ordinary tool invocation — a generalized
 * icon-plus-summary header with a disclosure over raw arguments and the
 * confirmation result. It renders as one static, directly readable line
 * stating the outcome: the subagent terminated.
 *
 * A call that is still preparing or running, was refused, or shared its turn
 * with sibling calls (the runtime records `terminated: false` there and the
 * run continues) is not a termination: it keeps the ordinary tool row and
 * its lifecycle status. The frames below come from the production
 * `SubagentTranscriptTab` and the exported predicate/component through
 * server rendering, so the row, its label, and the absence of any disclosure
 * are the ones the renderer produces.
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
const AT = "2026-10-13T00:00:00.000Z";

const message = (id, role, content = "", extra = {}) => ({
  id,
  role,
  content,
  createdAt: AT,
  status: "complete",
  ...extra,
});

/** The `Task` call that opens the delegation's transcript turn. */
function taskCall() {
  return message("t1", "tool", "", {
    toolName: "Task",
    toolCallId: "call-1",
    toolStatus: "success",
    toolArgs: { agent: "explorer", task: "Migrate the cache layer" },
    toolResult: {
      details: {
        delegationId: "d1",
        agent: "explorer",
        status: "running",
        startedAt: Date.parse(AT),
        toolCalls: 1,
        turns: 1,
      },
    },
  });
}

function childRow(id, extra) {
  return message(id, "tool", "", {
    parentToolCallId: "call-1",
    agentName: "explorer",
    toolStatus: "success",
    ...extra,
  });
}

/**
 * A terminate call the runtime recorded as ending the run: its result says
 * `terminated: true`, and its text is the runtime's confirmation sentence.
 */
function terminatedCall(id, callId) {
  return childRow(id, {
    toolName: "SubagentTerminate",
    toolCallId: callId,
    toolArgs: {},
    toolResult: {
      content: [
        {
          type: "text",
          text: "Run ended. The main agent receives this run's last contiguous run of ordinary assistant text.",
        },
      ],
      details: { terminated: true },
    },
  });
}

async function setup(lng = "en") {
  const vite = await createServer({
    root, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  await i18n.init({
    lng,
    resources: { [lng]: { translation: flattenCatalog(catalogs[lng]) } },
    interpolation: { escapeValue: false },
  });
  const { SubagentTranscriptTab } = await vite.ssrLoadModule(
    "/src/components/workpanel/SubagentTranscriptTab.tsx",
  );
  const { SubagentTerminateRow, isSubagentTerminated } = await vite.ssrLoadModule(
    "/src/features/chat/transcript/SubagentTerminateRow.tsx",
  );
  const { SlotSessionProvider } = await vite.ssrLoadModule(
    "/src/plugins/renderer-slots/use-slots.tsx",
  );
  const { useAppStore } = await vite.ssrLoadModule("/src/stores/app-store.ts");
  const withProviders = (node) =>
    createElement(
      I18nextProvider,
      { i18n },
      createElement(SlotSessionProvider, { sessionId: "s1" }, node),
    );
  const render = (messages) => {
    Object.assign(useAppStore.getInitialState(), {
      activeSessionId: "s1",
      sessions: [{ id: "s1", source: "local", title: "fixture" }],
      messages,
      agentStatuses: { s1: { currentTurnId: "turn-parent" } },
      runningSessions: { s1: true },
      settings: { enterToSend: true },
    });
    return renderToStaticMarkup(
      withProviders(createElement(SubagentTranscriptTab, { delegationId: "d1" })),
    );
  };
  const renderRow = (msg) =>
    renderToStaticMarkup(withProviders(createElement(SubagentTerminateRow, { message: msg })));
  return { vite, render, renderRow, isSubagentTerminated };
}

test("a recorded termination renders as one static terminated line, not a tool row", async () => {
  const { vite, render } = await setup();
  try {
    const html = render([
      taskCall(),
      message("a1", "assistant", "Cache reads are migrated."),
      terminatedCall("term-1", "c-term"),
    ]);
    // Exactly one dedicated termination row, keeping the source identity.
    assert.equal((html.match(/transcript-terminate-row/g) ?? []).length, 1);
    const rowStart = html.indexOf('class="transcript-terminate-row"');
    assert.ok(rowStart >= 0, "termination row missing");
    const rowHtml = html.slice(rowStart, rowStart + 500);
    assert.match(rowHtml, /data-message-id="term-1"/);
    assert.match(rowHtml, /data-tool-name="SubagentTerminate"/);
    // The outcome is stated directly, in the row's own text.
    assert.match(rowHtml, />Subagent terminated</);
    assert.match(rowHtml, /role="status"/);
    // No ordinary tool-row interaction: no button/disclosure, no generic
    // tool icon or summary, and neither the raw arguments nor the result
    // payload is printed anywhere in the row.
    assert.doesNotMatch(rowHtml, /<button|aria-expanded|tool-row-icon|tool-row-summary|tool-row-caret/);
    assert.doesNotMatch(rowHtml, /terminated&quot;|&quot;terminated|Run ended/);
    assert.doesNotMatch(html, /transcript-terminate-label[^>]*><button/);
    // The surrounding transcript rows are untouched.
    assert.match(html, /Migrate the cache layer/);
  } finally { await vite.close(); }
});

test("the terminated line reads in the session language", async () => {
  const { vite, renderRow } = await setup("zh-CN");
  try {
    const html = renderRow(terminatedCall("term-zh", "c-zh"));
    assert.match(html, /transcript-terminate-row/);
    assert.match(html, />子代理已终止</);
    assert.match(html, /aria-label="子代理已终止"/);
  } finally { await vite.close(); }
});

test("only a persisted termination qualifies; every other outcome keeps the ordinary row", async () => {
  const { vite, render, isSubagentTerminated } = await setup();
  try {
    const terminated = terminatedCall("term-1", "c-term");
    assert.equal(isSubagentTerminated(terminated), true);

    // Still running: no result yet, so no outcome is claimed.
    const running = childRow("term-run", {
      toolName: "SubagentTerminate",
      toolCallId: "c-run",
      toolStatus: "running",
      toolArgs: {},
    });
    assert.equal(isSubagentTerminated(running), false);

    // Preparing: the call has not executed.
    const preparing = { ...running, id: "term-prep", toolCallId: "c-prep", toolStatus: "preparing" };
    assert.equal(isSubagentTerminated(preparing), false);

    // Shared turn: the runtime recorded that the run did NOT end.
    const shared = childRow("term-shared", {
      toolName: "SubagentTerminate",
      toolCallId: "c-shared",
      toolArgs: {},
      toolResult: {
        content: [
          {
            type: "text",
            text: "The run did not end: SubagentTerminate was not the only call in this turn.",
          },
        ],
        details: { terminated: false },
      },
    });
    assert.equal(isSubagentTerminated(shared), false);

    // Refused: an error outcome, never a termination.
    const refused = {
      ...terminated,
      id: "term-err",
      toolCallId: "c-err",
      toolStatus: "error",
      isError: true,
    };
    assert.equal(isSubagentTerminated(refused), false);

    // Another tool carrying the same flag is not this built-in.
    const otherTool = { ...terminated, id: "term-other", toolCallId: "c-other", toolName: "Read" };
    assert.equal(isSubagentTerminated(otherTool), false);

    // In the tab, the running and shared-turn calls keep the ordinary tool
    // row: no terminated line is drawn for either, and each keeps its own
    // status presentation.
    const html = render([taskCall(), running, shared]);
    assert.doesNotMatch(html, /transcript-terminate-row/);
    assert.doesNotMatch(html, /Subagent terminated</);
    assert.match(html, /data-message-id="term-run"/);
    assert.match(html, /status-running/);
    assert.match(html, /data-message-id="term-shared"/);
    // The ordinary row names the tool by its localized identity, never the
    // raw protocol word alone.
    assert.match(html, /Subagent Terminate/, "the ordinary row must carry the localized terminate identity");
  } finally { await vite.close(); }
});
