/**
 * A delegate's terminal report in its own transcript.
 *
 * The runtime ends a delegated run through `SubmitReport`; the call carries the
 * report text and an accepted result says `accepted: true`. That row is the
 * run's deliverable, not an ordinary tool invocation: it renders as a
 * dedicated, always-expanded section with a quiet localized title and the
 * report's own Markdown. While the call is still streaming, the same section
 * shows the partially written body as a draft; a rejected or cancelled call
 * falls back to the ordinary tool row, and a reopened transcript only ever
 * shows the final state.
 *
 * Every frame below comes from the production `SubagentTranscriptTab` (or the
 * inline `SubagentRunRows`) through Vite server rendering with the real store,
 * i18n, Markdown and stylesheet wiring.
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

// Markdown reads the theme from documentElement while rendering highlighted
// code; server rendering has no DOM, so the one field it reads is stubbed.
globalThis.document ??= { documentElement: { dataset: {} } };

const root = fileURLToPath(new URL("..", import.meta.url));
const AT = "2026-12-09T00:00:00.000Z";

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
      },
    },
  });
}

function childRow(id, extra) {
  return message(id, "tool", "", {
    parentToolCallId: "call-1",
    agentName: "explorer",
    ...extra,
  });
}

/** The report a delegate submits: Markdown with a heading, list and code. */
const REPORT = [
  "## Result",
  "",
  "Migrated cache reads onto the new layer.",
  "",
  "- Verified: the cache suite passes",
  "- Open: rewrite the writer",
  "",
  "```ts",
  "export const read = (id: string) => cache.get(id);",
  "```",
].join("\n");

/** Two successive partial spellings of the same call's `report` argument. */
const DRAFT_ONE = "## Result\n\nMigrated cache";
const DRAFT_TWO = "## Result\n\nMigrated cache reads onto the new layer.";

/** A submission the runtime installed: its result records the acceptance. */
function acceptedReport(id = "r1", callId = "c1", report = REPORT) {
  return childRow(id, {
    toolName: "SubmitReport",
    toolCallId: callId,
    toolStatus: "success",
    toolArgs: report === undefined ? {} : { report },
    toolResult: {
      content: [
        {
          type: "text",
          text: "Report submitted to the main agent. This delegated run is complete; do not call SubmitReport again.",
        },
      ],
      details: { accepted: true },
    },
  });
}

/** A live submission whose argument is still being written. */
function draftReport(id = "r1", callId = "c1", report = DRAFT_ONE, extra = {}) {
  return childRow(id, {
    toolName: "SubmitReport",
    toolCallId: callId,
    toolStatus: "running",
    status: "streaming",
    toolArgs: { report },
    ...extra,
  });
}

/** A submission the runtime refused: an error row, never a report section. */
function rejectedReport(id = "r2", callId = "c2") {
  return childRow(id, {
    toolName: "SubmitReport",
    toolCallId: callId,
    toolStatus: "error",
    status: "complete",
    isError: true,
    toolArgs: { report: "A draft the runtime refused." },
    toolResult: {
      content: [{ type: "text", text: "The report cannot be empty." }],
      details: { accepted: false },
      isError: true,
    },
  });
}

function cancelledReport(id = "r3", callId = "c3") {
  return childRow(id, {
    toolName: "SubmitReport",
    toolCallId: callId,
    toolStatus: "error",
    status: "aborted",
    isError: true,
    toolArgs: { report: "A cancelled draft." },
    toolResult: {
      content: [{ type: "text", text: "The call was cancelled." }],
      details: { accepted: false },
      isError: true,
    },
  });
}

async function setup() {
  const vite = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: flattenCatalog(catalogs.en) } },
    interpolation: { escapeValue: false },
  });
  const { SubagentTranscriptTab } = await vite.ssrLoadModule(
    "/src/components/workpanel/SubagentTranscriptTab.tsx",
  );
  const { SubagentRunRows } = await vite.ssrLoadModule(
    "/src/features/chat/transcript/ToolRow.tsx",
  );
  const { SubagentReportSection, subagentReport } = await vite.ssrLoadModule(
    "/src/features/chat/transcript/SubagentReportSection.tsx",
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
  const renderRun = (items) =>
    renderToStaticMarkup(
      withProviders(
        createElement(SubagentRunRows, {
          run: { agentName: "explorer", items },
          agentName: "explorer",
          variant: "dock",
          scrollable: false,
        }),
      ),
    );
  const renderSection = (node) => renderToStaticMarkup(withProviders(node));
  return { vite, render, renderRun, renderSection, subagentReport, SubagentReportSection };
}

/** The one report section, isolated from the rest of the frame. */
function reportSection(html) {
  const start = html.indexOf('<section class="subagent-report"');
  if (start < 0) return "";
  const end = html.indexOf("</section>", start);
  return end < 0 ? "" : html.slice(start, end + "</section>".length);
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test("an accepted submission renders as a distinct always-expanded report section", async () => {
  const { vite, render } = await setup();
  try {
    const html = render([
      taskCall(),
      childRow("read-1", {
        toolName: "Read",
        toolCallId: "c-read",
        toolStatus: "success",
        toolArgs: { path: "src/cache/read.ts" },
        toolResult: { content: [{ type: "text", text: "export const read = 1;" }] },
      }),
      acceptedReport(),
    ]);
    const section = reportSection(html);
    assert.notEqual(section, "", "the accepted report draws its own section");
    assert.equal(count(html, 'data-subagent-report="accepted"'), 1);
    assert.equal(count(html, 'data-subagent-report="draft"'), 0);
    assert.match(section, /class="subagent-report" aria-labelledby="[^"]+"/);
    assert.doesNotMatch(section, /aria-busy/);
    // One quiet localized title, and nothing else in the head.
    assert.match(section, /<h3 class="subagent-report-title" id="[^"]+">Report<\/h3>/);
    assert.equal(count(section, "subagent-report-title"), 1);
    // The report's own Markdown is rendered in full, not flattened to text.
    assert.match(section, /<h2[^>]*>Result<\/h2>/);
    assert.match(section, /<ul[^>]*>/);
    assert.match(section, /<pre>/);
    assert.match(section, /<code/);
    assert.match(section, /Migrated cache reads onto the new layer\./);
    // The body appears exactly once: neither the call's acknowledgement nor a
    // second rendering duplicates it.
    assert.equal(count(html, "Migrated cache reads onto the new layer."), 1);
    assert.doesNotMatch(html, /Report submitted to the main agent/);
    // No tool chrome, disclosure, status badge, icon, or raw argument JSON.
    assert.doesNotMatch(section, /tool-row/);
    assert.doesNotMatch(section, /aria-expanded/);
    assert.doesNotMatch(section, /tool-row-body|tool-row-head|tool-row-icon/);
    assert.doesNotMatch(section, /Running|Completed|Done|Pending|Failed/);
    assert.doesNotMatch(section, /&quot;report&quot;|accepted&quot;|\{&quot;/);
    // No nested viewport of its own: the child panel owns the only scrollbar.
    assert.doesNotMatch(section, /data-scroll-owner|overflow-y|role="group"/);
    // The neighbouring ordinary tool keeps its existing row.
    assert.match(html, /class="tool-row[^"]*"[^>]*data-message-id="read-1"|data-message-id="read-1"[^>]*class="tool-row/);
    assert.match(html, /class="tool-row[^"]*"/);
  } finally {
    await vite.close();
  }
});

test("a streaming submission shows two successive chunks in one draft, then one accepted section", async () => {
  const { vite, render } = await setup();
  try {
    const first = render([taskCall(), draftReport("r1", "c1", DRAFT_ONE)]);
    const firstSection = reportSection(first);
    assert.notEqual(firstSection, "", "the first chunk draws the report section");
    assert.match(firstSection, /data-message-id="r1"[^>]*data-subagent-report="draft"|data-subagent-report="draft"[^>]*data-message-id="r1"/);
    assert.match(firstSection, /aria-busy="true"/);
    assert.match(firstSection, /Migrated cache/);
    assert.doesNotMatch(firstSection, /onto the new layer/);

    // The next chunk is the same row (same message id), not a second draft.
    const second = render([taskCall(), draftReport("r1", "c1", DRAFT_TWO)]);
    const secondSection = reportSection(second);
    assert.equal(count(second, '<section class="subagent-report"'), 1);
    assert.equal(count(second, 'data-subagent-report="draft"'), 1);
    assert.equal(count(second, "Migrated cache"), 1, "the earlier chunk is superseded, not repeated");
    assert.match(secondSection, /Migrated cache reads onto the new layer\./);
    assert.match(secondSection, /aria-busy="true"/);
    // A draft never claims a terminal status or a delivered report.
    assert.doesNotMatch(secondSection, /accepted|Completed|Done/);

    // Acceptance replaces the draft in the same place with the final body.
    const final = render([taskCall(), acceptedReport("r1", "c1", REPORT)]);
    const finalSection = reportSection(final);
    assert.equal(count(final, '<section class="subagent-report"'), 1);
    assert.equal(count(final, 'data-subagent-report="accepted"'), 1);
    assert.equal(count(final, 'data-subagent-report="draft"'), 0);
    assert.doesNotMatch(finalSection, /aria-busy/);
    assert.match(finalSection, /Migrated cache reads onto the new layer\./);
    assert.equal(count(final, "Migrated cache reads onto the new layer."), 1);
    assert.match(finalSection, /<h2[^>]*>Result<\/h2>/);
    assert.match(finalSection, /<ul[^>]*>/);
    assert.match(finalSection, /<pre>/);
    // Same outer frame before and after acceptance: state changes, layout does not.
    for (const section of [secondSection, finalSection]) {
      assert.match(section, /^<section class="subagent-report" aria-labelledby="[^"]+"[^>]*><h3 class="subagent-report-title"/);
      assert.equal(count(section, "subagent-report-body"), 1);
      assert.doesNotMatch(section, /tool-row|aria-expanded/);
    }
  } finally {
    await vite.close();
  }
});

test("a rejected or cancelled draft stops presenting as a report", async () => {
  const { vite, render } = await setup();
  try {
    const html = render([taskCall(), rejectedReport(), cancelledReport()]);
    assert.doesNotMatch(html, /subagent-report/);
    assert.doesNotMatch(html, /data-subagent-report/);
    // Each keeps the ordinary tool row and states its own failure.
    for (const id of ["r2", "r3"]) {
      assert.match(html, new RegExp(`class="tool-row[^"]*status-error[^"]*"[^>]*data-message-id="${id}"`));
    }
  } finally {
    await vite.close();
  }
});

test("a reopened transcript shows the final state only", async () => {
  const { vite, render } = await setup();
  try {
    // A persisted row keeps its running status but is no longer streaming.
    const reopenedRunning = childRow("r9", {
      toolName: "SubmitReport",
      toolCallId: "c9",
      toolStatus: "running",
      status: "complete",
      toolArgs: { report: "## Reopened\n\nA draft that was never accepted." },
    });
    const html = render([taskCall(), reopenedRunning]);
    assert.doesNotMatch(html, /data-subagent-report/);
    assert.doesNotMatch(html, /subagent-report/);
    assert.match(html, /class="tool-row[^"]*status-running[^"]*"[^>]*data-message-id="r9"/);

    const accepted = [taskCall(), acceptedReport()];
    const first = render(accepted);
    const reopened = render(accepted);
    for (const frame of [first, reopened]) {
      const section = reportSection(frame);
      assert.notEqual(section, "", "a reopened page keeps the report section");
      assert.match(section, /data-subagent-report="accepted"/);
      assert.doesNotMatch(section, /aria-busy|draft/);
      assert.match(section, /<h2[^>]*>Result<\/h2>/);
      assert.match(section, /<ul[^>]*>/);
      assert.match(section, /<pre>/);
      assert.doesNotMatch(section, /aria-expanded|tool-row|role="button"/);
      // The report is not collapsed to a one-line summary anywhere.
      assert.doesNotMatch(frame, /transcript-handoff-row|subagent-answer/);
    }
  } finally {
    await vite.close();
  }
});

test("the predicate distinguishes draft, accepted, and everything else", async () => {
  const { vite, subagentReport } = await setup();
  try {
    assert.deepEqual(subagentReport(acceptedReport()), { state: "accepted", report: REPORT });
    assert.deepEqual(subagentReport(draftReport("r1", "c1", DRAFT_TWO)), {
      state: "draft",
      report: DRAFT_TWO,
    });
    // A preparing call can already carry a partial argument.
    assert.deepEqual(
      subagentReport(childRow("p", { toolName: "SubmitReport", toolStatus: "preparing", status: "streaming", toolArgs: { report: "half" } })),
      { state: "draft", report: "half" },
    );
    // While the arguments stream, the preparing row carries the cumulative preview.
    assert.deepEqual(
      subagentReport(childRow("pv", { toolName: "SubmitReport", toolStatus: "preparing", status: "streaming", reportPreview: "## Result\n\nMigrated cache" })),
      { state: "draft", report: "## Result\n\nMigrated cache" },
    );
    // The call's own argument wins once it exists; a blank preview is no report.
    assert.deepEqual(
      subagentReport(childRow("pa", { toolName: "SubmitReport", toolStatus: "preparing", status: "streaming", toolArgs: { report: "full" }, reportPreview: "partial" })),
      { state: "draft", report: "full" },
    );
    assert.equal(
      subagentReport(childRow("pe", { toolName: "SubmitReport", toolStatus: "preparing", status: "streaming", reportPreview: "   " })),
      null,
    );
    // Not streaming any more: a persisted row is never a draft.
    assert.equal(subagentReport(draftReport("r1", "c1", DRAFT_TWO, { status: "complete" })), null);
    // A refused call is an error even if its arguments look like a report.
    assert.equal(subagentReport(rejectedReport()), null);
    assert.equal(subagentReport(cancelledReport()), null);
    // A success without the runtime's acceptance is not a finalized report.
    assert.equal(
      subagentReport(childRow("s", { toolName: "SubmitReport", toolStatus: "success", toolArgs: { report: "x" }, toolResult: { details: {} } })),
      null,
    );
    // An accepted result with a blank or missing body is not a report.
    assert.equal(subagentReport(acceptedReport("b1", "cb", "   \n ")), null);
    assert.equal(subagentReport({ ...acceptedReport("b2", "cb2"), toolArgs: undefined }), null);
    // A different tool that happens to carry the same result shape is not one.
    assert.equal(subagentReport({ ...acceptedReport(), toolName: "Read" }), null);
    // Legacy assistant text stays assistant text.
    assert.equal(subagentReport(message("a1", "assistant", "Old report prose.")), null);
  } finally {
    await vite.close();
  }
});

test("the inline delegate run renders the same draft and accepted sections instead of tool rows", async () => {
  const { vite, renderRun } = await setup();
  try {
    const draft = renderRun([{ kind: "tool", message: draftReport("r1", "c1", DRAFT_TWO) }]);
    assert.equal(count(draft, 'data-subagent-report="draft"'), 1);
    assert.match(reportSection(draft), /aria-busy="true"/);
    assert.match(reportSection(draft), /Migrated cache reads onto the new layer\./);

    const html = renderRun([
      { kind: "tool", message: acceptedReport() },
      { kind: "answer", message: message("a1", "assistant", "Earlier narration stays.") },
      { kind: "tool", message: rejectedReport() },
    ]);
    assert.equal(count(html, 'data-subagent-report="accepted"'), 1);
    assert.equal(count(html, "Migrated cache reads onto the new layer."), 1);
    assert.match(reportSection(html), /<h2[^>]*>Result<\/h2>/);
    // The neighbouring refused call and the historic answer keep their rows.
    assert.match(html, /subagent-answer/);
    assert.match(html, /Earlier narration stays\./);
    assert.match(html, /tool-row/);
  } finally {
    await vite.close();
  }
});

test("the section renders without a surrounding transcript and keeps Markdown interactive", async () => {
  const { vite, renderSection, SubagentReportSection } = await setup();
  try {
    const html = renderSection(
      createElement(SubagentReportSection, { message: acceptedReport() }),
    );
    assert.match(html, /<h2[^>]*>Result<\/h2>/);
    assert.match(html, /<ul[^>]*>/);
    assert.match(html, /<pre>/);
    assert.doesNotMatch(html, /aria-busy|draft/);
  } finally {
    await vite.close();
  }
});
