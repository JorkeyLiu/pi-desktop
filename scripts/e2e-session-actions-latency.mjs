#!/usr/bin/env node
// Real desktop, preload and Host SQLite for the two user-reported slow paths:
// sidebar session deletion and conversation fork. No provider or model call is
// involved; the only fixture is the seeded transcript itself.
//
// Scenario:
//   1. two short sessions plus one session longer than the renderer page;
//   2. delete the active short session through the two-step row action and
//      measure click -> row gone + fallback session active;
//   3. branch the long session through the row action and measure
//      click -> child row + child active;
//   4. the child opens on its newest page only, while `sessionGet` proves the
//      stored child still holds the whole copied transcript;
//   5. scrolling to the top edge pages the older history in;
//   6. a duplicate branch click while the fork is in flight yields one child.
//
// Optional: PI_SESSION_ACTIONS_EVIDENCE_DIR=<dir> writes a screenshot.
// Optional: PI_SESSION_ACTIONS_KEEP_TMP=1 keeps the harness-owned temporary
// root on every exit path; the retained path is printed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { resolveElectronBinary } from "./e2e/boot.mjs";
import { e2eEnv } from "./e2e/visibility.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  HarnessLifecycle,
  keepFlagEnabled,
  noteCleanupOutcome,
  stopChildProcess,
} from "./e2e/harness-lifecycle.mjs";

const PAGE_SIZE = 100; // the tail page `selectSession` reads
const LONG_ROWS = 150;
const rowText = (index) => `row-${String(index).padStart(3, "0")}`;

const root = mkdtempSync(join(tmpdir(), "pi-session-actions-e2e-"));
const lifecycle = new HarnessLifecycle({
  ownedDir: root,
  keep: keepFlagEnabled(process.env.PI_SESSION_ACTIONS_KEEP_TMP),
  label: "session-actions-latency",
});
lifecycle.installSignalHandlers();
// Declared outside both try blocks: the outer catch reads it to tell a
// setup failure from a body failure, and block-scoped declarations in
// the try would be invisible (and in TDZ) there.
let bodyStarted = false;
try {
const dataDir = join(root, "data");
const project = join(root, "project");
mkdirSync(project);
const evidence = process.env.PI_SESSION_ACTIONS_EVIDENCE_DIR;
if (evidence) mkdirSync(evidence, { recursive: true });

// Gate + track synchronously before start: no await between them, so a
// signal cleanup cannot begin in between and miss this host. A failed
// local stop below stays registered and is retried by lifecycle cleanup.
lifecycle.assertCanLaunch("seed host");
const host = new Host(resolveHostBinary(), dataDir);
const trackedHost = lifecycle.trackHost(host, "host");
await host.start();
await host.call("workspace.set", { path: project });

const seedSession = async (title, rows) => {
  const { session } = await host.call("session.create", {
    title,
    projectPath: project,
  });
  for (let index = 0; index < rows; index += 1) {
    await host.call("session.appendMessage", {
      sessionId: session.id,
      message: {
        id: randomUUID(),
        role: index % 2 === 0 ? "user" : "assistant",
        content: rowText(index),
        status: "complete",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      },
    });
  }
  return session;
};

const deleteTarget = await seedSession("Delete me", 3);
const fallbackTarget = await seedSession("Fallback", 3);
const longSource = await seedSession("Long source", LONG_ROWS);
await trackedHost.stop();

const { appDir, electronBinary } = resolveElectronBinary();
const port = Number(process.env.PI_SESSION_ACTIONS_CDP_PORT || 9411);
const env = e2eEnv({
  ...process.env,
  PI_DESKTOP_DATA_DIR: dataDir,
  PI_DESKTOP_START_MAXIMIZED: "0",
  ELECTRON_RENDERER_URL: "",
});
delete env.ELECTRON_RUN_AS_NODE;
// Authoritative gate immediately before the synchronous spawn: a signal
// that landed during the seed phase above must not let Electron launch
// under an in-flight cleanup that already snapshotted its steps.
lifecycle.assertCanLaunch("desktop");
const child = spawn(
  electronBinary,
  [`--remote-debugging-port=${port}`, `--user-data-dir=${join(root, "profile")}`, "."],
  {
    cwd: appDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  },
);
let ws;
lifecycle.addStep(async () => {
  try {
    ws?.close();
  } finally {
    await stopChildProcess(child, { termTimeoutMs: 5_000 });
  }
}, "desktop");
let output = "";
child.stdout.on("data", (chunk) => {
  output += chunk;
});
child.stderr.on("data", (chunk) => {
  output += chunk;
});

let primaryError;
try {
  bodyStarted = true;
  let target;
  await waitFor(
    async () => {
      try {
        target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(
          (entry) =>
            entry.type === "page" &&
            entry.url.includes("index.html") &&
            !entry.url.includes("plugin-launcher"),
        );
        return !!target;
      } catch {
        return false;
      }
    },
    30_000,
    "desktop CDP target",
  );
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          JSON.stringify(result.exceptionDetails),
      );
    }
    return result.result.value;
  };
  const invoke = (name, ...args) =>
    evaluate(
      `(async () => { const r = await window.piDesktop.invoke(` +
        `window.piDesktop.channels.invoke[${JSON.stringify(name)}], ` +
        `...${JSON.stringify(args)}); if (!r.ok) throw new Error(JSON.stringify(r.error)); ` +
        `return r.data; })()`,
    );
  const rowBox = (selector) => `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: "nearest" });
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const hit = document.elementFromPoint(x, y);
    return { x, y, hit: !!hit && element.contains(hit) };
  })()`;
  /** A real pointer click, so the row and menu see genuine input. */
  const clickSelector = async (selector, label) => {
    let box = null;
    await waitFor(
      async () => {
        const candidate = await evaluate(rowBox(selector));
        if (!candidate?.hit) return false;
        box = candidate;
        return true;
      },
      15_000,
      label,
    );
    await send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: box.x,
      y: box.y,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: box.x,
      y: box.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: box.x,
      y: box.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    return box;
  };
  const sessionRow = (id) =>
    `[data-sidebar-session-row="${id}"]`;
  const activeRowId = () =>
    evaluate(
      `(document.querySelector("[data-sidebar-session-row].active") || {})` +
        `?.getAttribute?.("data-sidebar-session-row") ?? null`,
    );
  /** Mark the start of one user action inside the page clock. */
  const mark = (label) =>
    evaluate(`(window.__piAction = { label: ${JSON.stringify(label)}, at: performance.now() })`);
  const elapsed = () =>
    evaluate(
      `(window.__piAction ? performance.now() - window.__piAction.at : null)`,
    );

  /**
   * Message rows painted in the visible transcript pane. The app keeps one
   * transcript per pane, so count only the scroller that painted text.
   */
  const visibleTranscript = () =>
    evaluate(`(() => {
      const scrollers = [...document.querySelectorAll(".thread-scroll")];
      const painted = scrollers.filter((scroller) => scroller.innerText.length > 0);
      const rows = painted.flatMap((scroller) => [...scroller.querySelectorAll(".message-row")]);
      const texts = rows
        .map((row) => (row.innerText.match(/row-\\d{3}/) || [null])[0])
        .filter(Boolean);
      const unique = [...new Set(texts)];
      return {
        scrollers: scrollers.length,
        paintedScrollers: painted.length,
        rows: rows.length,
        messages: unique.length,
        oldest: unique[0] ?? null,
        newest: unique[unique.length - 1] ?? null,
      };
    })()`);

  await waitFor(
    () =>
      evaluate(
        `!document.querySelector(".startup-splash") && !!document.querySelector('[data-nav="settings"]')`,
      ),
    30_000,
    "desktop ready",
  );
  await waitFor(
    () =>
      evaluate(
        `${JSON.stringify(sessionRow(deleteTarget.id))} !== null && ` +
          `!!document.querySelector(${JSON.stringify(sessionRow(deleteTarget.id))}) && ` +
          `!!document.querySelector(${JSON.stringify(sessionRow(fallbackTarget.id))}) && ` +
          `!!document.querySelector(${JSON.stringify(sessionRow(longSource.id))})`,
      ),
    20_000,
    "seeded session rows",
  );

  // ---------------------------------------------------------------- deletion
  assert.equal(
    (await invoke("sessionList")).sessions.length,
    3,
    "three seeded sessions are listed",
  );
  await clickSelector(
    `${sessionRow(deleteTarget.id)} .thread-item-main`,
    "delete target row is clickable",
  );
  await waitFor(
    async () => (await activeRowId()) === deleteTarget.id,
    10_000,
    "delete target becomes active",
  );

  await clickSelector(
    `${sessionRow(deleteTarget.id)} [data-action="session-menu"]`,
    "delete target row menu opens",
  );
  const deleteItem = `[role="menuitem"][data-action="delete-session"]`;
  await waitFor(
    () => evaluate(`!!document.querySelector(${JSON.stringify(deleteItem)})`),
    10_000,
    "delete action is offered",
  );
  await clickSelector(deleteItem, "delete action arms");
  await waitFor(
    () =>
      evaluate(
        `(document.querySelector(${JSON.stringify(deleteItem)}) || {})` +
          `?.getAttribute?.("data-armed") === "true"`,
      ),
    10_000,
    "delete action arms for its confirming click",
  );
  await mark("delete-confirm");
  await clickSelector(deleteItem, "delete action confirms");
  await waitFor(
    async () => {
      const active = await activeRowId();
      return (
        !(await evaluate(
          `!!document.querySelector(${JSON.stringify(sessionRow(deleteTarget.id))})`,
        )) &&
        active !== null &&
        active !== deleteTarget.id
      );
    },
    15_000,
    "deleted row gone and fallback session active",
  );
  const deleteMs = await elapsed();
  const fallbackActive = await activeRowId();
  assert.ok(
    fallbackActive === fallbackTarget.id || fallbackActive === longSource.id,
    `a surviving seeded session took over after the delete: ${fallbackActive}`,
  );
  assert.equal(
    (await invoke("sessionList")).sessions.length,
    2,
    "the host no longer lists the deleted session",
  );

  // -------------------------------------------------------------------- fork
  await clickSelector(
    `${sessionRow(longSource.id)} .thread-item-main`,
    "long source row is clickable",
  );
  await waitFor(
    async () =>
      (await activeRowId()) === longSource.id &&
      (await evaluate(
        `document.querySelector(".thread-scroll")?.innerText.includes(${JSON.stringify(rowText(LONG_ROWS - 1))}) === true`,
      )),
    20_000,
    "long source opens on its newest rows",
  );

  const sourceFrame = await visibleTranscript();
  console.log(`SESSION ACTIONS SOURCE ROWS ${JSON.stringify(sourceFrame)}`);

  const childIdsBefore = (await invoke("sessionList")).sessions.map((session) => session.id);
  await clickSelector(
    `${sessionRow(longSource.id)} [data-action="session-menu"]`,
    "long source row menu opens",
  );
  const forkItem = `[role="menuitem"][data-action="fork-session"]`;
  await waitFor(
    () => evaluate(`!!document.querySelector(${JSON.stringify(forkItem)})`),
    10_000,
    "branch action is offered",
  );
  // Two synchronous activations of one menu item: the second click lands while
  // the first fork is still in flight, which is what the guard must coalesce.
  await evaluate(`(window.__piAction = { label: "fork-branch", at: performance.now() })`);
  await evaluate(
    `(() => { const item = document.querySelector(${JSON.stringify(forkItem)}); ` +
      `if (!item) throw new Error("branch action missing"); ` +
      `item.click(); item.click(); return true; })()`,
  );
  await waitFor(
    async () => {
      const active = await activeRowId();
      return active !== null && !childIdsBefore.includes(active);
    },
    20_000,
    "forked child row appears and becomes active",
  );
  const forkMs = await elapsed();
  const childId = await activeRowId();
  const childIdsAfter = (await invoke("sessionList")).sessions.map((session) => session.id);
  assert.equal(
    childIdsAfter.length - childIdsBefore.length,
    1,
    `a duplicate branch click produced exactly one child: ${JSON.stringify(childIdsAfter)}`,
  );

  // The initial frame is one bounded page; the stored child is complete.
  await waitFor(
    () =>
      evaluate(
        `document.querySelector(".thread-scroll")?.innerText.includes(${JSON.stringify(rowText(LONG_ROWS - 1))}) === true`,
      ),
    20_000,
    "forked child transcript paints its newest rows",
  );
  const childFrame = await visibleTranscript();
  console.log(`SESSION ACTIONS CHILD ROWS ${JSON.stringify(childFrame)}`);
  assert.ok(
    childFrame.messages > 0 &&
      childFrame.messages <= PAGE_SIZE &&
      childFrame.oldest !== rowText(0),
    `the branch opens on one bounded page (${childFrame.messages} painted messages, oldest ${childFrame.oldest})`,
  );
  assert.equal(
    await evaluate(
      `document.querySelector(".thread-scroll")?.innerText.includes(${JSON.stringify(rowText(0))}) === true`,
    ),
    false,
    "the oldest row is not part of the first frame",
  );
  const childDetail = await invoke("sessionGet", { id: childId, messageLimit: 1 });
  assert.equal(
    childDetail.session.messageCount,
    LONG_ROWS,
    "the child stored the whole copied transcript",
  );
  assert.ok(
    childDetail.session.hasMoreBefore === true,
    "older child history stays pageable",
  );

  // Older history is still reachable through the ordinary read window. The
  // transcript continues past history only for offsets a reader produced: a
  // wheel gesture plus the scroll in one task, repeated while it pages.
  await evaluate(`(window.__piAction = { label: "page-older", at: performance.now() })`);
  await waitFor(
    async () => {
      const scrolled = await evaluate(`(() => {
        const scroller = document.querySelector(".thread-scroll");
        if (!scroller) return false;
        scroller.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -600 }),
        );
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        return true;
      })()`);
      if (!scrolled) return false;
      return evaluate(
        `document.querySelector(".thread-scroll")?.innerText.includes(${JSON.stringify(rowText(0))}) === true`,
      );
    },
    30_000,
    "older branch history pages in at the top edge",
    150,
  );
  const pageMs = await elapsed();

  if (evidence) {
    const result = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(
      join(evidence, "session-actions-latency.png"),
      Buffer.from(result.data, "base64"),
    );
  }

  // The list reconciliation the delete click used to wait for, measured on its
  // own so the removed stage has a concrete cost.
  const listMs = await evaluate(`(async () => {
    const started = performance.now();
    await window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionList);
    return performance.now() - started;
  })()`);
  console.log(`SESSION ACTIONS LIST ${listMs.toFixed(1)} ms`);

  const timings = {
    deleteMs,
    forkMs,
    pageMs,
    listMs,
    sourceMessages: sourceFrame.messages,
    childMessages: childFrame.messages,
    longRows: LONG_ROWS,
  };
  console.log(`SESSION ACTIONS TIMINGS ${JSON.stringify(timings)}`);
  console.log(
    "PASS session actions latency: delete settled with its fallback before the list " +
      "reconciliation, branch opened on one bounded page of a fully stored child, " +
      "older history paged in, and a duplicate branch click produced one child",
  );
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  if (primaryError) {
    console.error("electron output tail:", output.slice(-2000));
  }
  noteCleanupOutcome(await lifecycle.cleanup("finally"), {
    label: "session-actions-latency",
  });
}
} catch (error) {
  // Only setup errors (before the body try) are handled here. Body
  // errors were already caught, labeled by the body catch above, and
  // cleaned up in its finally (cleanup is idempotent) — relabeling them
  // "setup failed" here would misreport the phase and duplicate the log.
  if (!bodyStarted) {
    noteCleanupOutcome(await lifecycle.cleanup("setup-failure"), {
      label: "session-actions-latency",
    });
    console.error(
      `session-actions-latency setup failed: ${error?.stack ?? String(error)} (owned temporary directory: ${root})`,
    );
  }
  if (!process.exitCode) process.exitCode = 1;
  throw error;
}
