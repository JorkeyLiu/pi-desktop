// Shared local fixture for the context-lifecycle variants: loopback
// scripted-model server, request inspection, prompt/settle sync points
// (fixture holds and recorded requests only — no sleeps), the real-DOM
// main-handoff settings path, and the composer undo path.
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createNestedDelegationModel } from "../nested-delegation-model.mjs";
import { waitFor } from "../wait.mjs";
import {
  openMainSettings,
  pickMainMode,
  savedMainSetting,
  typeMainValue,
  waitSavedMainSetting,
} from "../main-handoff-ui.mjs";

export const SCENARIO = "E2E-CONTEXT-LIFECYCLE";
// Wire markers of the retired model-called protocol. Scenarios assert
// their ABSENCE on ordinary requests under the runtime-owned protocol;
// they must never be answered or offered again.
export const ASK_TEXT = "[Context handoff required]";
export const HANDOFF_TOOL = "MainHandoff";
export const NOTICE_OPEN = "[runtime context notice]";
export const MESSAGE_NOTICE = "rebuilt deterministically as message flow";
export const TASK_NOTICE = "rebuilt deterministically as task flow";
// The one manual projection's notice (`HYBRID_BOUNDARY_NOTICE` in
// `packages/agent-runtime/src/context-checkpoint-preparation.ts`): history
// through the latest finalized assistant response as the conversation,
// work strictly after it as task-flow receipts. Legacy notices above stay
// for the preserved self-handoff installs and already-filed records.
export const HYBRID_NOTICE = "rebuilt deterministically as one hybrid rebuild";
export const REBUILD_CHANNEL = "window.piDesktop.channels.invoke.agentRebuildContext";

export function count(text, marker) {
  return text.split(marker).length - 1;
}

export function lastUserText(record) {
  for (let i = (record.messages ?? []).length - 1; i >= 0; i -= 1) {
    const message = record.messages[i];
    if (message.role === "user") {
      return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    }
  }
  return "";
}

export function gate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

/** The delegation id a Task started receipt recorded, from a tool result. */
export function startedDelegationId(record) {
  const texts = [...record.toolResults.values()].map((entry) => entry.text);
  for (const text of texts) {
    const match = /Delegation (\S+) started:/.exec(text);
    if (match) return match[1];
  }
  return null;
}

/** The framed injection messages of one request (user role, transient). */
export function framedInjections(record) {
  return (record.messages ?? []).filter((m) => JSON.stringify(m).includes("[main-session handoff"));
}

export function noticeIndexes(record) {
  const out = [];
  (record.messages ?? []).forEach((m, i) => {
    if (JSON.stringify(m).includes(NOTICE_OPEN)) out.push(i);
  });
  return out;
}

/**
 * Isolated-summary identification (runtime-owned protocol): a summary
 * request declares NO tools, carries no forced `tool_choice`, and its
 * system prompt is the summary-specific one — never the session's task
 * system prompt. The runtime routes it through the existing compaction
 * header seam (`disableContinuation` + provider/session headers), so
 * the absence of continuation state is part of the same identification:
 * the request body must not carry a `previous_response_id` (Responses
 * continuation) — chat-completions bodies simply never have one.
 *
 * The runtime's handoff summary system prompt is `HANDOFF_SYSTEM_PROMPT`
 * ("You are a context handoff assistant. …", in
 * `pi-runtime-compaction-summary.ts`, sent by
 * `generateHandoffSummaryWithUsage`) — deliberately distinct from the
 * structured-compaction summary prompt, so this marker cannot match a
 * generic compaction request.
 */
export const SUMMARY_SYSTEM_MARKER = "context handoff assistant";

/** A forced choice is an object naming a function; "auto"/"none"/absent are not forced. */
export function hasForcedToolChoice(record) {
  return Boolean(record.toolChoice) && typeof record.toolChoice === "object";
}

export function isSummaryRequest(record) {
  return (record.toolNames ?? []).length === 0
    && !hasForcedToolChoice(record)
    && (record.systemText ?? "").includes(SUMMARY_SYSTEM_MARKER)
    && !record.body?.previous_response_id;
}

/** Every ordinary (non-summary) request in a slice, for no-exposure asserts. */
export function ordinaryRequests(records) {
  return records.filter((r) => !isSummaryRequest(r));
}

/**
 * Assert the retired model-called protocol never appears on ordinary
 * requests: no handoff tool declaration, no parked ask/reminder text,
 * no forced tool choice.
 */
export function assertNoModelHandoffExposure(records, label) {
  for (const record of ordinaryRequests(records)) {
    assert.ok(!(record.toolNames ?? []).includes(HANDOFF_TOOL), `${label}: request ${record.index} must not offer the ${HANDOFF_TOOL} tool`);
    assert.ok(!record.raw.includes(ASK_TEXT), `${label}: request ${record.index} must not carry the parked handoff ask`);
    assert.ok(!hasForcedToolChoice(record), `${label}: request ${record.index} must not force a tool_choice`);
  }
}

export function startModelServer(respond) {
  const model = createNestedDelegationModel(respond);
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "taskflow-fixture", object: "model" }] }));
      return;
    }
    return model.handler(req, res);
  });
  return { model, server };
}

export async function waitForRequest(model, predicate, label, fromIndex = 0) {
  let found = null;
  await waitFor(() => {
    found = model.state.requests.slice(fromIndex).find(predicate) ?? null;
    return Boolean(found);
  }, 90_000, label);
  return found;
}

/** Send one prompt (submission-probed) and wait for the turn to settle. */
export async function promptAndSettle(driver, model, sessionId, text, label) {
  const before = model.state.requests.length;
  await driver.sendPrompt(text);
  const probeText = text.replace(/\s+/g, " ").trim().slice(0, 48);
  let submitted = false;
  try {
    await waitFor(
      async () => {
        if (model.state.requests.length > before) return true;
        return driver.evaluate(
          `Boolean(document.querySelector('[data-scroll-owner="transcript"]')) && (document.body?.textContent ?? "").replace(/\\s+/g, " ").includes(${JSON.stringify(probeText)})`,
        ).catch(() => false);
      },
      20_000,
      `${label}: prompt submitted`,
    );
    submitted = true;
  } catch {
    submitted = false;
  }
  assert.equal(submitted, true, `${label}: prompt was submitted to the session`);
  // A transcript probe can pass before the turn actually starts; the
  // settle is only real once a provider request is recorded and the
  // session then goes idle.
  await waitFor(() => model.state.requests.length > before, 90_000, `${label}: provider request recorded`);
  await driver.waitForIdle(sessionId, `${label}: turn settled`);
  return before;
}

/** Set the main self-handoff row to an enabled kind+value through the UI. */
export async function setMainHandoff(driver, kindLabel, displayValue, expectedSaved, label) {
  await openMainSettings(driver);
  await pickMainMode(driver, kindLabel);
  await waitFor(async () => (await savedMainSetting(driver))?.kind === expectedSaved.kind, 15_000, `${label}: kind saved on mode pick`);
  if (displayValue !== null) {
    await typeMainValue(driver, String(displayValue));
  }
  await waitSavedMainSetting(driver, expectedSaved, `${label}: saved section read back`);
}

/** Undo through the composer `/undo-rebuild` path; returns the restore mark. */
export async function undoViaComposer(driver) {
  await driver.runSlashCommand("undo-rebuild");
  let mark = null;
  await waitFor(
    async () => {
      const events = await driver.compactionEvents();
      const end = [...events].reverse().find(
        (e) => e.type === "compaction_end" && e.strategy === "context_restore" && e.ok === true,
      );
      mark = end?.mark ?? null;
      return Boolean(mark);
    },
    60_000,
    "undo installed a context_restore checkpoint",
  );
  return mark;
}

export async function withServer(respond, fn) {
  const { model, server } = startModelServer(respond);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    return await fn({ model, server, baseUrl });
  } finally {
    try { server.closeAllConnections?.(); await new Promise((done) => server.close(done)).catch(() => undefined); } catch { /* teardown */ }
  }
}

/** Assert the run stayed clean: no renderer exception, no model error. */
export function assertClean(driver, model) {
  assert.deepEqual(driver.exceptions.map(String), [], "the renderer raised no exception");
  assert.deepEqual(model.state.errors.map(String), [], "the scripted model saw no unanswerable request");
}
