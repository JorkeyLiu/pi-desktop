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
export const ASK_TEXT = "[Context handoff required]";
export const NOTICE_OPEN = "[runtime context notice]";
export const MESSAGE_NOTICE = "rebuilt deterministically as message flow";
export const TASK_NOTICE = "rebuilt deterministically as task flow";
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

/** `about N of T tokens` from the transient ask — the resolved threshold. */
export function askThreshold(record) {
  const match = /of (\d+) tokens/.exec(record.raw);
  return match ? Number(match[1]) : null;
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
