#!/usr/bin/env node
// E2E-MAIN-SELF-HANDOFF-runtime-owned: the real built Desktop (hidden window
// via the harness `e2eEnv()`), preload IPC, Host SQLite and agent sidecar,
// with one loopback scripted OpenAI-compatible model as the only model
// boundary. No real provider, paid account, user desktop instance, user
// profile, or network endpoint is touched. Every provider request the
// runtime sends is recorded and asserted on — the wire is the evidence.
//
// Protocol under test (runtime-owned; this script owns only the harness):
// thresholds/settings/install shapes are unchanged from the retired
// model-called protocol, but the model is never asked to author a
// handoff. At a safe turn boundary past the threshold the runtime itself
// makes ONE isolated summary request on the run's current model through
// the existing compaction header seam (`completeSimple` +
// `withCompactionRequestHeaders`: provider/session headers ride along,
// continuation disabled). The summary request is identified on the wire
// by: no tools declared, no forced `tool_choice`, and the
// summary-specific system prompt (`context handoff assistant` —
// see `isSummaryRequest` in `scripts/e2e/context-lifecycle/fixture.mjs`).
// Its freeform text reply installs through the existing checkpoint
// family (`strategy: "task_flow"`, `rebuildMode: "message_flow"`,
// identity-only `details.mainHandoff`) and rides the next ordinary
// request as exactly one framed user-role injection. Ordinary requests
// never offer a handoff tool and never carry a parked ask/reminder.
//
// Phases:
//   A. Settings user path: Settings → Agent → Main-session self-handoff row:
//      default Off, pick Context size, set 1k tokens, saved section read
//      back over IPC. (Section copy text is owned with the UI/docs change
//      and deliberately not pinned here.)
//   B. Threshold + isolated summary + continuation: an oversized seeded
//      history crosses 1k; the summary request carries no tools and the
//      summary system prompt; the next ordinary request carries the
//      message-flow notice + exactly one framed injection with the
//      summary text, no raw tool receipts, no handoff tool/ask anywhere.
//   C. Reentry / latest-only: a second oversized prompt fires a second
//      isolated summary; the following request carries generation 2's
//      text as its sole framed injection (never both summaries).
//   D. The one manual hybrid rebuild end to end (no chooser, no mode on
//      the wire): its request reaches the model with the hybrid notice
//      and this turn's prompt, and excludes the framed handoff injection
//      — the summary lives only in the handoff checkpoint's retained
//      tail, never in a raw row a rebuild projects (see phase D
//      rationale). The self-handoff installs in B/C remain the preserved
//      legacy `message_flow` path; only the manual rebuild changed.
//   E. Restart/resume: quit + relaunch on the same data/profile; the
//      installed hybrid projection from phase D still reaches the model.
//   F. Off + delegate: with the setting Off, no summary request fires;
//      the main model delegates via Task and answers from the report.
//   G. Live visibility: a held summary shows generating activity (no
//      success row) until release + auto-continue; a transient 500 shows
//      retrying activity and installs on retry (not terminal failure).
//
// Environment: a built Desktop (`apps/desktop/out`), the Electron binary from
// `scripts/e2e/boot.mjs`, the host-core binary, fresh temp HOME/data/profile/
// project. Launch: `node scripts/e2e-main-self-handoff.mjs`.
// `PI_MAINHANDOFF_KEEP=1` keeps the temp root.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { repositoryRoot } from "./e2e/boot.mjs";
import { waitFor } from "./e2e/wait.mjs";
import { createNestedDelegationModel } from "./e2e/nested-delegation-model.mjs";
import {
  HANDOFF_MAX_RAW_ATTEMPTS,
  activityIsGenerating,
  activityIsRetrying,
  assertNoLiveHandoffActivity,
  assertNoModelHandoffExposure,
  clickHandoffCopy,
  expandHandoffSummary,
  gate,
  handoffRows as renderedHandoffRows,
  installClipboardRecorder,
  isSummaryRequest,
  waitForHandoffActivity,
  waitForHandoffElapsedAdvance,
} from "./e2e/context-lifecycle/fixture.mjs";
import {
  awaitCheckpoint,
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  MANUAL_HYBRID_REBUILD_MODE,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
  toolRow,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-MAIN-SELF-HANDOFF-runtime-owned";
const HANDOFF_TOOL = "MainHandoff";
const ASK_TEXT = "[Context handoff required]";
const SETTINGS_GET = "window.piDesktop.channels.invoke.settingsGet";
const root = repositoryRoot();
const keep = process.env.PI_MAINHANDOFF_KEEP === "1";
const paths = createTaskflowWorkspace("pi-main-self-handoff", keep);
const runResult = { scenario: SCENARIO, phases: {} };

const EARLY_USER = "EARLY-USER: start the main handoff fixture and read notes.txt.";
const SECOND_USER = "SECOND-USER: continue the main handoff fixture task.";
const HANDOFF_ONE = "HANDOFF-ONE-MARKER: first runtime-owned summary; notes.txt was read and the rebuild fixture is midway.";
const HANDOFF_TWO = "HANDOFF-TWO-MARKER: second runtime-owned summary; supersedes the first.";
const HANDOFF_THREE = "HANDOFF-THREE-MARKER: **MH-GEN3-STRONG** third runtime-owned summary from the held generation.";
const HANDOFF_RETRY = "HANDOFF-RETRY-MARKER: **MH-RETRY-STRONG** summary installed after a transient retry.";
const HELD3_USER = "HELD3-USER: start the fixture history for the held generation.";
const HELD3_TURN = "HELD3-TURN: cross the threshold; this summary generation is held in flight.";
const RETRY3_TURN = "RETRY3-TURN: cross the threshold; the first summary attempt fails transiently.";
const held3Gate = gate();
const held3Rows = [
  row("mh-held3-user", "user", HELD3_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("mh-held3-filler", "assistant", "HELD3-FILLER: seeded occupancy over the 1k setting. ".repeat(240), { createdAt: new Date(1_760_000_002_000).toISOString(), usage: { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 } }),
];
const retry3Rows = [
  row("mh-retry3-user", "user", "RETRY3-USER: start the fixture history for the retry generation.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("mh-retry3-filler", "assistant", "RETRY3-FILLER: seeded occupancy over the 1k setting. ".repeat(240), { createdAt: new Date(1_760_000_002_000).toISOString(), usage: { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 } }),
];
const PRE_REPLY = "PRE-HANDOFF-REPLY: initial big-history reply before the boundary summary.";
const CONTINUED_ONE = "CONTINUED-AFTER-HANDOFF-ONE: replying on the rebuilt context.";
const BIG2_MARKER = "BIG2-PROMPT: second oversized turn for the repeated-handoff boundary.";
const DELEGATE_REPORT = "DELEGATE-REPORT-MARKER: notes.txt says the fixture note.";
const ORDINARY_RESULT = "ORDINARY-RESULT-BODY: the raw notes file contents.";
const NOTICE_OPEN = "[runtime context notice]";
const MESSAGE_NOTICE = "rebuilt deterministically as message flow";
const TASK_NOTICE = "rebuilt deterministically as task flow";
const HYBRID_NOTICE = "rebuilt deterministically as one hybrid rebuild";
const DELEGATE_BRIEF = "Read notes.txt and report its contents.";
const DELEGATE_PROMPT = "DELEGATE-NOW: delegate reading notes.txt to the explorer.";

const FIXTURE_USAGE = { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 };
const FILLER = "FILLER-HANDOFF-BODY: seeded history so occupancy crosses the 1k setting. ".repeat(240);

const handoffRows = [
  row("mh-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  toolRow("mh-row-read", "Read", "mh-call-read", { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  row("mh-assistant-filler", "assistant", FILLER, { createdAt: new Date(1_760_000_002_000).toISOString(), usage: FIXTURE_USAGE }),
  row("mh-user-2", "user", SECOND_USER, { createdAt: new Date(1_760_000_003_000).toISOString() }),
  row("mh-assistant-final", "assistant", "SEEDED-FINAL: seeded history reply.", { createdAt: new Date(1_760_000_004_000).toISOString(), usage: FIXTURE_USAGE }),
];
const delegateRows = [
  row("mh-del-user", "user", "DELEGATE-SEED: a short history for the delegate phase.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("mh-del-final", "assistant", "DELEGATE-SEED-FINAL: ready.", { createdAt: new Date(1_760_000_002_000).toISOString(), usage: FIXTURE_USAGE }),
];

/** Count non-overlapping occurrences of one fixed marker. */
function count(text, marker) {
  return text.split(marker).length - 1;
}

function lastUserText(record) {
  for (let i = (record.messages ?? []).length - 1; i >= 0; i -= 1) {
    const message = record.messages[i];
    if (message.role === "user") {
      return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    }
  }
  return "";
}

let summaryCalls = 0;
let taskCalls = 0;
let big2ReadCalls = 0;
let held3Summaries = 0;
let retry3Summaries = 0;

/**
 * The scripted model. Decision order is deliberate: the isolated summary
 * request is answered FIRST and identified by `isSummaryRequest` (no
 * tools + summary system prompt), never by prompt/ask text. The summary
 * generation is counted from the wire, so a second boundary firing is
 * observable as a second summary request. Ordinary requests answer as
 * before and must never carry the retired protocol (asserted in the
 * phases, not here).
 */
function respond(record) {
  const raw = record.raw;
  const lastUser = lastUserText(record);
  if (isSummaryRequest(record)) {
    if (raw.includes(HELD3_USER)) {
      held3Summaries += 1;
      return held3Summaries === 1
        ? { hold: held3Gate.promise, text: HANDOFF_THREE }
        : { text: HANDOFF_THREE };
    }
    if (raw.includes("RETRY3-USER")) {
      retry3Summaries += 1;
      return retry3Summaries === 1
        ? { httpStatus: 500, httpError: "fixture transient summary failure" }
        : { text: HANDOFF_RETRY };
    }
    summaryCalls += 1;
    // HANDOFF_TWO. The BIG2 ordinary context already carries ONE in its
    // serialized history when the second summary fires.
    return { text: summaryCalls === 1 ? HANDOFF_ONE : HANDOFF_TWO };
  }
  if (raw.includes(HANDOFF_THREE)) return { text: "HELD3-CONTINUED: replying on the held generation." };
  if (raw.includes(HANDOFF_RETRY)) return { text: "RETRY3-CONTINUED: replying after the retry install." };
  if (lastUser.includes(BIG2_MARKER) && !raw.includes(HANDOFF_TWO)) {
    big2ReadCalls += 1;
    return { calls: [{ id: `mh-big2-read-${big2ReadCalls}`, name: "Read", args: { path: "notes.txt" } }] };
  }
  // The delegate's own request carries the brief as its task; answer it.
  if (lastUser.includes(DELEGATE_BRIEF)) {
    return { text: DELEGATE_REPORT };
  }
  if (lastUser.includes("DELEGATE-NOW") && taskCalls === 0 && (record.toolNames ?? []).includes("Task")) {
    taskCalls += 1;
    // The product catalog in this isolated profile has exactly one
    // built-in definition, `general`; there is no `explorer` id.
    return { calls: [{ id: "mh-task-call", name: "Task", args: { agent: "general", description: "Read fixture notes", task: DELEGATE_BRIEF } }] };
  }
  if (raw.includes(DELEGATE_REPORT)) return { text: "MAIN-AFTER-DELEGATE-FINAL: delivery received." };
  if (raw.includes(HANDOFF_TWO)) return { text: "POST-HANDOFF-TWO-REPLY: continuing on the latest handoff." };
  if (raw.includes(HANDOFF_ONE)) return { text: CONTINUED_ONE };
  return { text: PRE_REPLY };
}

const model = createNestedDelegationModel(respond);
const server = createServer((req, res) => {
  if (req.method === "GET" && req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "taskflow-fixture", object: "model" }] }));
    return;
  }
  return model.handler(req, res);
});

let tree = null;
let driver = null;

/** Open Settings → Agent and wait for the main self-handoff section. */
async function openMainSettings(current) {
  const has = await current.evaluate(`Boolean(document.querySelector('[data-testid="main-self-handoff-section"]'))`);
  if (!has) {
    await current.evaluate(`document.querySelector('[data-nav="settings"]')?.click()`);
    await waitFor(() => current.evaluate(`Boolean(document.querySelector(".settings-shell, .settings-nav"))`), 30_000, "settings shell rendered");
    const nav = await current.evaluate(`Boolean(document.querySelector('[data-testid="settings-nav-agents"]'))`);
    if (nav) {
      await current.evaluate(`document.querySelector('[data-testid="settings-nav-agents"]')?.click()`);
    } else {
      await current.evaluate(`window.__PI_DESKTOP__?.setSettingsTab?.("agents")`);
    }
  }
  await waitFor(
    () => current.evaluate(`Boolean(document.querySelector('[data-testid="main-self-handoff-section"]'))`),
    30_000,
    "main self-handoff section rendered",
  );
}

/** Pick one option of the main row's mode menu by its visible (en) label. */
async function pickMainMode(current, label) {
  await current.evaluate(`(() => {
    const section = document.querySelector('[data-testid="main-self-handoff-section"]');
    const trigger = section?.querySelector("button.settings-menu-select-trigger");
    if (!trigger) throw new Error("main self-handoff mode trigger not rendered");
    trigger.scrollIntoView({ block: "center" });
    trigger.click();
  })()`);
  await waitFor(
    () => current.evaluate(`document.querySelectorAll(".settings-menu-select-menu [role='option']").length >= 3`),
    15_000,
    `main mode menu opened (${label})`,
  );
  await current.evaluate(`(() => {
    const options = Array.from(document.querySelectorAll(".settings-menu-select-menu [role='option']"));
    const hit = options.find((o) => (o.textContent ?? "").trim().replace(/\\s+/g, " ").includes(${JSON.stringify(label)}));
    if (!hit) throw new Error("main mode option not offered: " + ${JSON.stringify(label)} + "; saw " + options.map((o) => o.textContent?.trim()).join(" | "));
    hit.click();
  })()`);
}

/**
 * Type into the main row's numeric field and commit on blur, like a user.
 *
 * Two sync facts drive this shape. (1) The field renders only once the
 * *renderer* has adopted the saved non-off kind — reading the saved section
 * back over IPC (the caller's wait) can win that race, so wait for the field
 * itself (by its aria-label, the en `settings.mainSelfHandoffThreshold`) to
 * appear instead of assuming it. (2) A lone synthetic "input" event is not
 * adopted by React's controlled number field (value tracker swallows it, so
 * the draft never moves and blur commits the stale value): fire input+change
 * together and the focusout/blur pair, the sequence the proven wake-kind
 * user-path harness uses for this shared row — then wait for the DOM draft
 * before blurring.
 */
async function typeMainValue(current, text) {
  const FIELD = `document.querySelector('[data-testid="main-self-handoff-section"] input.settings-threshold-input[aria-label="Self-handoff threshold"]')`;
  await waitFor(() => current.evaluate(`Boolean(${FIELD})`), 15_000, "main self-handoff numeric field rendered");
  await current.evaluate(`(() => {
    const input = ${FIELD};
    if (!input) throw new Error("main self-handoff numeric field not rendered");
    input.scrollIntoView({ block: "center" });
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, ${JSON.stringify(text)}); else input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await waitFor(
    () => current.evaluate(`${FIELD}?.value === ${JSON.stringify(text)}`),
    15_000,
    `main self-handoff draft adopted (${text})`,
  );
  await current.evaluate(`(() => {
    const input = ${FIELD};
    if (!input) return;
    input.blur();
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
  })()`);
}

async function mainTriggerLabel(current) {
  return current.evaluate(
    `document.querySelector('[data-testid="main-self-handoff-section"] button.settings-menu-select-trigger .settings-menu-select-trigger-label')?.textContent?.trim() ?? null`,
  );
}

async function savedMainSetting(current) {
  const settings = await current.invoke(SETTINGS_GET);
  return settings?.mainSelfHandoff ?? null;
}

/** Wait until a recorded provider request satisfies `predicate`. */
async function waitForRequest(predicate, label, fromIndex = 0) {
  let found = null;
  await waitFor(() => {
    found = model.state.requests.slice(fromIndex).find(predicate) ?? null;
    return Boolean(found);
  }, 90_000, label);
  return found;
}

async function openSession(current, sessionId, label) {
  await current.selectSession(sessionId);
  // Ownership proof, not node existence: no secondary-window plate presented
  // (`is-active`), the selected sidebar row carries the active marker, and
  // the composer is the visible one — `checkVisibility` rejects a composer
  // retained under a hidden settings plate. Querying presence alone matched
  // the inert chat underneath a still-open settings window.
  try {
    await waitFor(
      async () => {
        const ownership = await current.sessionOwnership(sessionId).catch(() => null);
        // The sidebar row mounts only once its project group lists the
        // session (a cold first open may not mount it), so ownership reads:
        // no plate presented + visible composer + transcript, and the row,
        // when mounted, must be the active one.
        return Boolean(ownership)
          && ownership.presentedPlate === null
          && ownership.composerVisible
          && ownership.transcriptPresent
          && (!ownership.sessionRowPresent || ownership.sessionRowActive);
      },
      60_000,
      `${label}: session selected in the renderer`,
    );
  } catch (error) {
    // Name the unmet ownership condition instead of a bare timeout.
    const state = await current.sessionOwnership(sessionId).catch((probeError) => ({ probeError: String(probeError) }));
    console.error(`DEBUG openSession ${JSON.stringify(label)} unmet ownership state=${JSON.stringify(state)}`);
    throw error;
  }
  await current.installCompactionRecorder(sessionId);
}

/**
 * Close the settings secondary window the way a user does: its own
 * top-right close control (`data-nav="close-secondary"` inside the settings
 * plate), which is the one dismissal path shared with the scrim and Escape.
 * `setSettingsTab(null)` never closed anything — it re-opens the settings
 * page on the default tab — so the retained plate stayed presented over an
 * inert chat and a later prompt went nowhere. Ownership is the presented
 * plate: after the click, no plate may carry `is-active` and the active
 * session's composer must be the visible one.
 */
async function closeMainSettings(current, sessionId, label) {
  await current.evaluate(`(() => {
    const plate = document.querySelector('[data-secondary-window-root="settings"]');
    const close = plate?.querySelector('[data-nav="close-secondary"]');
    if (!close) throw new Error("settings secondary-window close control not rendered");
    close.scrollIntoView({ block: "center" });
    close.click();
  })()`);
  try {
    await waitFor(
      async () => {
        const ownership = await current.sessionOwnership(sessionId).catch(() => null);
        return Boolean(ownership)
          && ownership.presentedPlate === null
          && ownership.composerVisible
          && ownership.transcriptPresent;
      },
      30_000,
      label,
    );
  } catch (error) {
    const state = await current.sessionOwnership(sessionId).catch((probeError) => ({ probeError: String(probeError) }));
    console.error(`DEBUG closeMainSettings ${JSON.stringify(label)} unmet ownership state=${JSON.stringify(state)}`);
    throw error;
  }
}

/** Send one prompt and wait for the turn to settle. */
async function prompt(current, sessionId, text, label) {
  const before = model.state.requests.length;
  await current.sendPrompt(text);
  // Submission evidence: the prompt must leave the composer within a short
  // bound — a provider request starts, or the exact text appears in the
  // visible transcript. A prompt typed into the wrong surface (settings
  // still open) fails HERE with the surface state attached, instead of
  // surfacing as a downstream wire timeout.
  const probeText = text.replace(/\s+/g, " ").trim().slice(0, 48);
  let submitted = false;
  try {
    await waitFor(
      async () => {
        if (model.state.requests.length > before) return true;
        return current.evaluate(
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
  const probe = await current.evaluate(`(() => {
    const composer = document.querySelector(".composer-input[contenteditable='true']");
    return {
      composerText: composer?.textContent ?? null,
      active: document.activeElement ? String(document.activeElement.tagName) + "." + String(document.activeElement.className) : null,
      settingsSectionPresent: Boolean(document.querySelector('[data-testid="main-self-handoff-section"]')),
      settingsShellPresent: Boolean(document.querySelector(".settings-shell")),
      bodySnippet: (document.body?.textContent ?? "").replace(/\\s+/g, " ").slice(-500),
    };
  })()`).catch((error) => ({ probeError: String(error) }));
  console.error(`DEBUG prompt ${JSON.stringify(label)} submitted=${submitted} requests=${model.state.requests.length} probe=${JSON.stringify(probe)}`);
  assert.equal(submitted, true, `${label}: prompt was submitted to the session (probe=${JSON.stringify(probe)})`);
  await current.waitForIdle(sessionId, `${label}: turn settled`);
  console.error(`DEBUG prompt ${JSON.stringify(label)} settled requests=${model.state.requests.length}`);
}

async function main() {
  tree = requireRunnableTree();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  writeFileSync(join(paths.projectDir, "notes.txt"), "fixture note for the handoff E2E\n");

  const seeded = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: baseUrl,
    title: "Main self-handoff fixture",
    rows: handoffRows,
  });
  const delegateSeeded = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: baseUrl,
    title: "Main self-handoff delegate fixture",
    rows: delegateRows,
  });
  const held3Seeded = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: baseUrl,
    title: "Main self-handoff held-generation fixture",
    rows: held3Rows,
  });
  const retry3Seeded = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: baseUrl,
    title: "Main self-handoff retry-generation fixture",
    rows: retry3Rows,
  });
  runResult.seeded = { handoff: seeded, delegate: delegateSeeded, held3: held3Seeded, retry3: retry3Seeded };
  const sessionId = seeded.sessionId;
  const exceptions = [];

  driver = await createDesktopDriver({ tree, paths, windowKey: "MAINHANDOFF" });
  await driver.launch();
  try {
    await openSession(driver, sessionId, "handoff session");
    runResult.phases.hidden = { startup: driver.hiddenEvidence.startup, beforeRun: await driver.assertHiddenWindow("after session open") };

    // ---------------- A. settings user path (default off → 1k tokens)
    await openMainSettings(driver);
    const initialLabel = await mainTriggerLabel(driver);
    assert.equal(initialLabel, "Off", `main row defaults to Off (saw ${initialLabel})`);
    // Section help copy is owned with the UI/docs change and is not
    // pinned here; the row's presence, default, order, and saved values
    // are the wire/UI contract this script proves.
    // The subagent section sits below and is a separate section.
    const order = await driver.evaluate(`(() => {
      const main = document.querySelector('[data-testid="main-self-handoff-section"]');
      const exec = document.querySelector('[data-testid="agent-execution-section"]');
      if (!main || !exec) return null;
      return Boolean(main.compareDocumentPosition(exec) & Node.DOCUMENT_POSITION_FOLLOWING);
    })()`);
    assert.equal(order, true, "main section renders above the subagent execution section");

    await pickMainMode(driver, "Context size");
    await waitFor(async () => (await savedMainSetting(driver))?.kind === "context-tokens", 15_000, "context-tokens saved on mode pick");
    await typeMainValue(driver, "1");
    await waitFor(
      async () => JSON.stringify(await savedMainSetting(driver)) === JSON.stringify({ kind: "context-tokens", value: 1000 }),
      15_000,
      "1k typed value saved as 1000 tokens",
    );
    const savedAfterSettings = await savedMainSetting(driver);
    runResult.phases.settings = { initialLabel, saved: savedAfterSettings, orderOk: order };

    // Close settings back to the session through its real close control and
    // wait for the presented plate to be gone with the visible composer —
    // `setSettingsTab(null)` never closed the plate at all (it re-opens
    // Settings on the default tab), and node presence matched the inert
    // chat retained underneath it.
    await closeMainSettings(driver, sessionId, "settings closed and composer back");
    await openSession(driver, sessionId, "handoff session after settings");

    // ---------------- B. threshold + isolated summary + continuation
    const beforeB = model.state.requests.length;
    await prompt(driver, sessionId, "Continue the main handoff fixture task.", "phase B first turn");
    // The isolated summary request: no tools, summary system prompt, on
    // the current model — and it is the ONLY summary request of the turn.
    const summary = await waitForRequest(
      (r) => isSummaryRequest(r),
      "phase B: isolated summary request reached the model",
      beforeB,
    );
    assert.deepEqual(summary.toolNames ?? [], [], "phase B: the summary request declares no tools");
    assert.equal(summary.model, "taskflow-fixture", "phase B: the summary rides the run's current model");
    // The first ordinary request after the summary carries the FRAMED
    // injection. (The summary request itself may contain HANDOFF_ONE's
    // conversation context; matching the raw marker would stop there and
    // never observe the installation.)
    const continued = await waitForRequest(
      (r) => r.index > summary.index && !isSummaryRequest(r) && requestText(r.body).includes("[main-session handoff"),
      "phase B: post-summary ordinary request carries the framed injection",
      beforeB,
    );
    const continuedText = requestText(continued.body);
    const framedInjections = (continued.body.messages ?? []).filter((m) => JSON.stringify(m).includes("[main-session handoff"));
    assert.equal(framedInjections.length, 1, "phase B: exactly one framed handoff injection rides the continuation");
    assert.equal(framedInjections[0].role, "user", "phase B: the injection rides the user role, transiently");
    assert.ok(JSON.stringify(framedInjections[0]).includes(HANDOFF_ONE), "phase B: the framed injection carries the isolated summary text");
    const userCarriers = (continued.body.messages ?? []).filter((m) => m.role === "user" && JSON.stringify(m).includes(HANDOFF_ONE));
    assert.equal(userCarriers.length, 1, "phase B: no second user message carries the summary text (injection is not duplicated into raw history)");
    assert.ok(continuedText.includes(MESSAGE_NOTICE), "phase B: continuation uses the generic message-flow projection");
    assert.equal(count(continuedText, NOTICE_OPEN), 1, "phase B: exactly one boundary notice");
    assert.ok(!continuedText.includes(ORDINARY_RESULT), "phase B: raw tool result body is dropped by message flow");
    // The whole turn, wire-level: exactly one summary request, and no
    // ordinary request offered the retired tool/ask/forced choice.
    const phaseBRequests = model.state.requests.slice(beforeB);
    assert.equal(phaseBRequests.filter(isSummaryRequest).length, 1, "phase B: exactly one isolated summary request fired");
    assertNoModelHandoffExposure(phaseBRequests, "phase B");
    runResult.phases.triggerSubmitContinue = {
      summaryIndex: summary.index,
      continuedIndex: continued.index,
      summaryCalls,
      messages: (continued.body.messages ?? []).length,
    };
    // Visibility (phase B): the installed generation-1 checkpoint is drawn
    // as a mainHandoff success row — never labelled message-flow — keyed to
    // the durable checkpoint id. Real toggle click renders the body;
    // real copy click copies it. No live activity may remain.
    {
      const detailB = await driver.sessionDetail(sessionId);
      await installClipboardRecorder(driver);
      await waitFor(async () => (await renderedHandoffRows(driver)).length >= 1, 30_000, "phase B: main handoff row rendered");
      const rowsB = await renderedHandoffRows(driver);
      const rowB = rowsB.find((r) => r.generation === "1");
      assert.ok(rowB, `phase B: a generation-1 main handoff row is drawn, saw ${JSON.stringify(rowsB)}`);
      assert.equal(rowB.testid, "main-handoff-checkpoint", "phase B: the success row is the mainHandoff row, not a message-flow row");
      assert.equal(rowB.checkpointId, detailB.compaction?.id, "phase B: the row anchors at the durable checkpoint id");
      assert.ok(!/message[- ]?flow/i.test(rowB.label ?? ""), `phase B: the row label never says message-flow, saw ${JSON.stringify(rowB.label)}`);
      const expandedB = await expandHandoffSummary(driver, { checkpointId: detailB.compaction?.id, generation: 1, expectedText: HANDOFF_ONE });
      assert.ok(expandedB.text.includes(HANDOFF_ONE), "phase B: the expanded row carries the exact generation-1 summary");
      assert.equal(expandedB.expanded, "true", "phase B: the toggle reports expanded after the real click");
      const copiedB = await clickHandoffCopy(driver, { checkpointId: detailB.compaction?.id, generation: 1 });
      assert.ok(copiedB.some((t) => t.includes(HANDOFF_ONE)), `phase B: copy copies the generation-1 summary, saw ${JSON.stringify(copiedB)}`);
      await assertNoLiveHandoffActivity(driver, "phase B after install");
      runResult.phases.visibilityB = { rows: rowsB, copied: true };
    }

    // ---------------- C. reentry: second summary, latest injection only
    const beforeC = model.state.requests.length;
    await prompt(driver, sessionId, `${BIG2_MARKER}\n${"SECOND-BIG-BODY: ".repeat(600)}`, "phase C second turn");
    const secondSummary = await waitForRequest(
      (r) => isSummaryRequest(r),
      "phase C: second isolated summary request fired on reentry",
      beforeC,
    );
    const second = await waitForRequest(
      (r) => r.index > secondSummary.index && !isSummaryRequest(r) && requestText(r.body).includes("[main-session handoff 2]"),
      "phase C: request after the second summary carries the generation-2 framed injection",
      beforeC,
    );
    const secondText = requestText(second.body);
    assert.ok(secondText.includes(MESSAGE_NOTICE), "phase C: still the generic message-flow projection");
    const framed = (second.body.messages ?? []).filter((m) => JSON.stringify(m).includes("[main-session handoff"));
    assert.equal(framed.length, 1, "phase C: exactly one framed injection rides the second continuation");
    assert.ok(JSON.stringify(framed[0]).includes(HANDOFF_TWO), "phase C: the framed injection is the latest summary");
    assert.ok(!JSON.stringify(framed[0]).includes(HANDOFF_ONE), "phase C: the latest-only injection never restates the superseded summary");
    const carryingOne = (second.body.messages ?? []).filter((m) => JSON.stringify(m).includes(HANDOFF_ONE));
    const carryingBoth = (second.body.messages ?? []).filter((m) => {
      const text = JSON.stringify(m);
      return text.includes(HANDOFF_ONE) && text.includes(HANDOFF_TWO);
    });
    assert.equal(carryingBoth.length, 0, "phase C: no single injected message carries both summaries (latest only)");
    const phaseCRequests = model.state.requests.slice(beforeC);
    assert.equal(phaseCRequests.filter(isSummaryRequest).length, 1, "phase C: exactly one summary fired in the reentry turn");
    assertNoModelHandoffExposure(phaseCRequests, "phase C");
    runResult.phases.repeatedHandoff = {
      secondSummaryIndex: secondSummary.index,
      index: second.index,
      handoffOneMessages: carryingOne.length,
      handoffOneInFramedInjection: JSON.stringify(framed[0]).includes(HANDOFF_ONE),
      handoffTwoCount: count(secondText, HANDOFF_TWO),
      summaryCalls,
    };
    // Visibility (phase C): generation 2 is installed. The expanded row
    // shows the latest summary only — never the superseded generation-1
    // text — and its identity matches the durable checkpoint.
    {
      const detailC = await driver.sessionDetail(sessionId);
      await waitFor(async () => (await renderedHandoffRows(driver)).some((r) => r.generation === "2"), 30_000, "phase C: generation-2 main handoff row rendered");
      const rowsC = await renderedHandoffRows(driver);
      const rowC = rowsC.find((r) => r.generation === "2");
      assert.ok(rowC, `phase C: a generation-2 row is drawn, saw ${JSON.stringify(rowsC)}`);
      assert.equal(rowC.checkpointId, detailC.compaction?.id, "phase C: the gen-2 row anchors at the durable checkpoint id");
      assert.ok(!/message[- ]?flow/i.test(rowC.label ?? ""), `phase C: the gen-2 row label never says message-flow, saw ${JSON.stringify(rowC.label)}`);
      const expandedC = await expandHandoffSummary(driver, { checkpointId: rowC.checkpointId, generation: 2, expectedText: HANDOFF_TWO });
      assert.ok(expandedC.text.includes(HANDOFF_TWO), "phase C: the expanded gen-2 row carries the latest summary");
      assert.ok(!expandedC.text.includes(HANDOFF_ONE), "phase C: the expanded gen-2 row never resurrects the superseded gen-1 summary (latest-only)");
      await assertNoLiveHandoffActivity(driver, "phase C after install");
      runResult.phases.visibilityC = { rows: rowsC };
    }

    // ---------------- D. the manual hybrid rebuild replaces the projection
    // Retained/excluded semantics, adapted to the runtime-owned shape
    // (grounded in `context-checkpoint-preparation.ts`):
    // - `prepareMainHandoff` files the summary ONLY as the final user
    //   message of the handoff checkpoint's retained tail (after the
    //   message-flow projection and its boundary notice); `details`
    //   carry identity only (`{version, generation}`), and the text is
    //   never a raw transcript row.
    // - That checkpoint is `strategy: "task_flow"` with
    //   `rebuildMode: "message_flow"` (the preserved self-handoff path,
    //   still asserted in B/C), so in the shared lifecycle it is a
    //   rebuild node, NOT the baseline (baseline = latest real
    //   compaction, `summary`/`fresh_window` only; none exists here).
    // - The one manual rebuild (hybrid; the panel has no chooser and the
    //   call omits `mode`) projects the raw window after the baseline
    //   plus the baseline's own view, then its hybrid notice — it never
    //   re-appends a prior checkpoint's retained tail. The framed
    //   injection therefore belongs to the handoff checkpoint alone:
    //   the manual hybrid rebuild excludes it, exactly as both legacy
    //   manual modes did.
    // The retired protocol differed (task flow retained the
    // model-authored prose generically, message flow excluded it)
    // because that prose WAS raw transcript text. What is preserved
    // here is the underlying rule: a manual rebuild replaces the
    // projection in force, built from raw rows after the baseline —
    // and the summary, not being one, does not survive it.
    const summariesBeforeD = summaryCalls;
    await driver.openContextInspector();
    const eventsBeforeD = (await driver.compactionEvents()).length;
    const panelD = await driver.assertNoContextRebuildChooser("phase D panel");
    assert.equal(panelD.mode, null, "phase D: the panel has no mode to choose (single manual hybrid)");
    assert.deepEqual(panelD.checked, [], "phase D: no mode option is checked — there is no chooser");
    await driver.rebuildFromContextPanel();
    const manualRebuild = await awaitCheckpoint(driver, { sinceIndex: eventsBeforeD, strategy: "task_flow", label: "phase D manual hybrid rebuild", mode: MANUAL_HYBRID_REBUILD_MODE });
    const detailD = await driver.sessionDetail(sessionId);
    assert.equal(detailD.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "phase D: durable details explicitly record the hybrid projection (no fallback)");
    assert.ok((detailD.compaction?.summary ?? "").includes("[hybrid rebuild:"), "phase D: the durable checkpoint carries the hybrid summary marker");
    const beforeHybridReq = model.state.requests.length;
    await prompt(driver, sessionId, "After the manual hybrid rebuild.", "phase D hybrid turn");
    const hybridReq = await waitForRequest((r) => requestText(r.body).includes(HYBRID_NOTICE), "phase D: hybrid request reached the model", beforeHybridReq);
    assert.ok(!requestText(hybridReq.body).includes(HANDOFF_TWO), "phase D: manual hybrid rebuild excludes the handoff injection (it lives only in the handoff checkpoint's retained tail, never in a raw row)");
    assert.ok(!requestText(hybridReq.body).includes("[main-session handoff"), "phase D: no framed handoff injection rides the hybrid rebuild");
    assert.ok(requestText(hybridReq.body).includes("After the manual hybrid rebuild."), "phase D: the hybrid request carries this turn's prompt verbatim");
    assert.ok(!requestText(hybridReq.body).includes(TASK_NOTICE) && !requestText(hybridReq.body).includes(MESSAGE_NOTICE), "phase D: no legacy manual notice rides the hybrid rebuild (the self-handoff message_flow notice in B/C is a different, preserved path)");
    assertNoModelHandoffExposure(model.state.requests.slice(beforeHybridReq), "phase D hybrid");
    assert.equal(summaryCalls, summariesBeforeD, "phase D: the manual rebuild fires no isolated summary");
    runResult.phases.manualRebuilds = { mode: MANUAL_HYBRID_REBUILD_MODE, mark: manualRebuild.mark.id, requestIndex: hybridReq.index, handoffTwoExcludedByHybrid: !requestText(hybridReq.body).includes(HANDOFF_TWO) };
    exceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  // ---------------- E. restart / resume on the same data and profile
  driver = await createDesktopDriver({ tree, paths, windowKey: "MAINHANDOFF" });
  await driver.launch();
  try {
    await openSession(driver, sessionId, "handoff session after relaunch");
    runResult.phases.hidden.afterRelaunch = await driver.assertHiddenWindow("after relaunch");
    const detail = await driver.sessionDetail(sessionId);
    assert.equal(detail.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "phase E: the installed manual hybrid projection from phase D survives the restart");
    const beforeRestartReq = model.state.requests.length;
    await prompt(driver, sessionId, "After the restart.", "phase E resumed turn");
    const resumed = await waitForRequest((r) => requestText(r.body).includes(HYBRID_NOTICE), "phase E: resumed request uses the installed hybrid projection from phase D", beforeRestartReq);
    runResult.phases.restartResume = { checkpoint: detail.compaction?.id ?? null, requestIndex: resumed.index };
    // Visibility (phase E): after relaunch the HISTORICAL mainHandoff row
    // is still drawn, nonempty and correctly anchored — even though the
    // governing projection is now the phase-D hybrid. A reopened summary
    // must not come back empty or re-anchored at the hybrid checkpoint.
    {
      await installClipboardRecorder(driver);
      await waitFor(async () => (await renderedHandoffRows(driver)).length >= 1, 30_000, "phase E: historical main handoff row rendered after relaunch");
      const rowsE = await renderedHandoffRows(driver);
      const rowE = [...rowsE].reverse().find((r) => r.generation === "2") ?? rowsE[0];
      assert.ok(rowE, `phase E: a historical mainHandoff row survives the relaunch, saw ${JSON.stringify(rowsE)}`);
      assert.equal(rowE.testid, "main-handoff-checkpoint", "phase E: the reopened row is the mainHandoff row");
      assert.ok(rowE.checkpointId && rowE.checkpointId !== detail.compaction?.id, "phase E: the historical row anchors at its own (superseded) checkpoint, not the governing hybrid");
      const expandedE = await expandHandoffSummary(driver, { checkpointId: rowE.checkpointId, generation: rowE.generation, expectedText: HANDOFF_TWO });
      assert.ok(expandedE.text.trim().length > 0, "phase E: the reopened historical summary is nonempty");
      assert.ok(expandedE.text.includes(HANDOFF_TWO), "phase E: the reopened historical row carries the generation-2 summary text");
      const copiedE = await clickHandoffCopy(driver, { checkpointId: rowE.checkpointId, generation: rowE.generation });
      assert.ok(copiedE.some((t) => t.includes(HANDOFF_TWO)), `phase E: copy on the reopened row copies the historical summary, saw ${JSON.stringify(copiedE)}`);
      await assertNoLiveHandoffActivity(driver, "phase E after relaunch");
      runResult.phases.visibilityE = { rows: rowsE, historicalCheckpointId: rowE.checkpointId };
    }

    // ---------------- F. delegate delivery with the setting Off
    await openMainSettings(driver);
    await pickMainMode(driver, "Off");
    await waitFor(async () => (await savedMainSetting(driver))?.kind === "off", 15_000, "phase F: main setting turned off");
    // Close settings with the same real close control as phase A; the
    // retained plate must stop being presented before the delegate session
    // is selected, or its composer stays inert underneath it.
    await closeMainSettings(driver, sessionId, "phase F: settings closed");
    await openSession(driver, delegateSeeded.sessionId, "delegate session");
    const beforeDelegate = model.state.requests.length;
    await prompt(driver, delegateSeeded.sessionId, DELEGATE_PROMPT, "phase F delegate turn");
    // The delegate's own first request carries the brief; the first later
    // request carrying the report back is the main model receiving the
    // delivery as a tool result. With the setting Off: no isolated
    // summary fires anywhere in this phase and no ordinary request
    // offers the retired handoff tool.
    const delegateReq = await waitForRequest(
      (r) => lastUserText(r).includes(DELEGATE_BRIEF),
      "phase F: delegate request carrying the brief reached the model",
      beforeDelegate,
    );
    const delivered = await waitForRequest(
      (r) => r.index > delegateReq.index && requestText(r.body).includes(DELEGATE_REPORT) && !isSummaryRequest(r),
      "phase F: delegate report delivered to the main model",
      beforeDelegate,
    );
    const phaseFRequests = model.state.requests.slice(beforeDelegate);
    assert.equal(phaseFRequests.filter(isSummaryRequest).length, 0, "phase F: setting Off fires no isolated summary request");
    assertNoModelHandoffExposure(phaseFRequests, "phase F");
    runResult.phases.delegateDelivery = {
      settingOff: (await savedMainSetting(driver))?.kind ?? null,
      delegateIndex: delegateReq.index,
      deliveredIndex: delivered.index,
      summaryRequests: 0,
      taskCalls,
    };
    exceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  // ---------------- G. live visibility: held generating + transient retry
  // (runs on the second launch; the setting is Off after phase F, so
  // re-enable 1k through the real settings row first.)
  driver = await createDesktopDriver({ tree, paths, windowKey: "MAINHANDOFF" });
  await driver.launch();
  try {
    await openSession(driver, held3Seeded.sessionId, "held-generation session");
    // Present the settings plate for real (a retained-but-hidden plate
    // answers clicks with nothing) before touching the mode trigger.
    // Full existing-helper sequence: nav click -> settings shell ->
    // Agents nav (the plate reopens on its LAST tab, so the main
    // section can exist in DOM yet stay invisible until Agents is
    // selected) -> visible mode trigger.
    {
      const triggerVisibleG = () => driver.evaluate(`(() => { const t=document.querySelector('[data-testid="main-self-handoff-section"] button.settings-menu-select-trigger'); return Boolean(t) && t.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }); })()`).catch(() => false);
      if (!(await triggerVisibleG())) {
        await driver.evaluate(`document.querySelector('[data-nav="settings"]')?.click()`);
        await waitFor(() => driver.evaluate(`Boolean(document.querySelector(".settings-shell, .settings-nav"))`), 30_000, "phase G: settings shell rendered");
        const navAgentsG = await driver.evaluate(`Boolean(document.querySelector('[data-testid="settings-nav-agents"]'))`);
        if (navAgentsG) {
          await driver.evaluate(`document.querySelector('[data-testid="settings-nav-agents"]')?.click()`);
        } else {
          await driver.evaluate(`window.__PI_DESKTOP__?.setSettingsTab?.("agents")`);
        }
        await waitFor(triggerVisibleG, 30_000, "phase G: settings plate presented with visible mode trigger");
      }
    }
    await pickMainMode(driver, "Context size");
    await waitFor(async () => (await savedMainSetting(driver))?.kind === "context-tokens", 15_000, "phase G: context-tokens re-enabled");
    await typeMainValue(driver, "1");
    await waitFor(async () => JSON.stringify(await savedMainSetting(driver)) === JSON.stringify({ kind: "context-tokens", value: 1000 }), 15_000, "phase G: 1k re-saved");
    await closeMainSettings(driver, held3Seeded.sessionId, "phase G: settings closed");
    await openSession(driver, held3Seeded.sessionId, "held-generation session after settings");

    // G1 held generating: the summary is gated in flight. The transcript
    // shows LIVE generating activity (generation/attempt/max/elapsed),
    // zero success rows, until the gate releases; then the run
    // auto-continues and the success row expands to the summary.
    {
      const beforeG1 = model.state.requests.length;
      await driver.sendPrompt(HELD3_TURN);
      const heldSummary = await waitForRequest((r) => r.index >= beforeG1 && isSummaryRequest(r) && r.raw.includes(HELD3_USER), "phase G1: held summary request reached the model", beforeG1);
      const genActivity = await waitForHandoffActivity(driver, activityIsGenerating, "phase G1: generating handoff activity visible while held");
      assert.equal(genActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "phase G1: the live activity stamps the raw attempt limit (3)");
      assert.ok(genActivity.attempt === "1" || genActivity.attempt === "0", `phase G1: the live activity stamps the current attempt, saw ${genActivity.attempt}`);
      assert.ok(genActivity.generation === "1" || genActivity.generation === null || genActivity.generation === undefined, `phase G1: the live activity stamps the candidate generation, saw ${genActivity.generation}`);
      assert.ok(genActivity.elapsedMs === null || genActivity.elapsedMs === undefined || /^\d+$/.test(genActivity.elapsedMs), `phase G1: elapsed is a real millisecond stamp, saw ${genActivity.elapsedMs}`);
      // Elapsed must ADVANCE while held (audit: List mount-time now froze
      // row ticks). Poll the same operation until its stamp grows.
      const elapsedAdvanceG1 = await waitForHandoffElapsedAdvance(driver, { scope: "main" });
      assert.ok(elapsedAdvanceG1.advanceMs >= 250, `phase G1: held elapsed advanced measurably, saw ${JSON.stringify(elapsedAdvanceG1)}`);
      runResult.phases.g1ElapsedAdvance = elapsedAdvanceG1;
      // Trigger snapshot: phase G armed a 1k context-tokens threshold, so
      // the held generating frame carries the resolved threshold (1000),
      // the decision estimate at/above it, and a labelled snapshot line.
      // The seeded filler row anchors the latest measured context at its
      // provider usage (24_400 total tokens), frozen at the decision —
      // assert that exact value, not merely a digit shape.
      assert.equal(genActivity.thresholdTokens, "1000", `phase G1: trigger snapshot states the resolved 1k threshold, saw ${genActivity.thresholdTokens}`);
      assert.ok(/^\d+$/.test(genActivity.estimatedContextTokens ?? "") && Number(genActivity.estimatedContextTokens) >= 1000, `phase G1: estimated context at the firing decision is at/above the threshold, saw ${genActivity.estimatedContextTokens}`);
      assert.equal(genActivity.latestMeasuredContextTokens, "24400", `phase G1: latest measured is the seeded filler row's provider usage (24400), saw ${genActivity.latestMeasuredContextTokens}`);
      assert.ok(/trigger threshold/i.test(genActivity.triggerText ?? "") && /estimated request context/i.test(genActivity.triggerText ?? "") && /latest measured 24\.4K/i.test(genActivity.triggerText ?? ""), `phase G1: snapshot line labels threshold, estimated context, and latest measured, saw ${JSON.stringify(genActivity.triggerText)}`);
      assert.equal((await renderedHandoffRows(driver)).length, 0, "phase G1: no success row is drawn while the summary is in flight");
      held3Gate.release();
      await driver.waitForIdle(held3Seeded.sessionId, "phase G1: turn settled after release (auto-continue)");
      const continuedG1 = await waitForRequest((r) => r.index > heldSummary.index && !isSummaryRequest(r) && requestText(r.body).includes(HANDOFF_THREE), "phase G1: continuation carries the held summary after auto-continue", beforeG1);
      assert.ok(continuedG1, "phase G1: the same run auto-continued on the new context");
      await assertNoLiveHandoffActivity(driver, "phase G1 after install");
      await installClipboardRecorder(driver);
      await waitFor(async () => (await renderedHandoffRows(driver)).length >= 1, 30_000, "phase G1: success row rendered after install");
      const detailG1 = await driver.sessionDetail(held3Seeded.sessionId);
      const rowG1 = (await renderedHandoffRows(driver)).find((r) => r.generation === "1");
      assert.ok(rowG1, "phase G1: a generation-1 row is drawn");
      assert.equal(rowG1.checkpointId, detailG1.compaction?.id, "phase G1: the row anchors at the durable checkpoint id");
      const expandedG1 = await expandHandoffSummary(driver, { checkpointId: detailG1.compaction?.id, generation: 1, strongMarker: "MH-GEN3-STRONG" });
      assert.ok(expandedG1.text.includes(HANDOFF_THREE.replaceAll("**", "")), "phase G1: the expanded row renders the plain visible held summary (markdown markers stripped)");
      const copiedG1 = await clickHandoffCopy(driver, { checkpointId: detailG1.compaction?.id, generation: 1 });
      assert.ok(copiedG1.some((t) => t.includes(HANDOFF_THREE)), `phase G1: copy copies the held summary, saw ${JSON.stringify(copiedG1)}`);
      runResult.phases.heldGenerating = { summaryIndex: heldSummary.index, activity: genActivity, continuedIndex: continuedG1.index, held3Summaries };
    }

    // G2 transient retry: the first summary attempt 500s. A retrying
    // activity (attempt/max stamps, auto-continue disposition — never a
    // terminal failure) is sampled during backoff; the retry installs,
    // the run auto-continues, and exactly the framed retry summary rides.
    {
      await openSession(driver, retry3Seeded.sessionId, "retry-generation session");
      const beforeG2 = model.state.requests.length;
      await driver.sendPrompt(RETRY3_TURN);
      await waitForRequest((r) => r.index >= beforeG2 && isSummaryRequest(r) && r.raw.includes("RETRY3-USER"), "phase G2: first (failing) summary request reached the model", beforeG2);
      // Opportunistically capture this operation's generating frame first;
      // the retrying frame below must restate its frozen snapshot exactly
      // (same operationId only — never compare across operations).
      let genActivityG2 = null;
      try {
        genActivityG2 = await waitForHandoffActivity(driver, activityIsGenerating, "phase G2: generating handoff activity visible while first attempt is in flight", { timeoutMs: 8_000 });
      } catch { genActivityG2 = null; }
      let retryActivity = null;
      try {
        retryActivity = await waitForHandoffActivity(driver, activityIsRetrying, "phase G2: retrying handoff activity visible during backoff", { timeoutMs: 30_000 });
      } catch { retryActivity = null; }
      await driver.waitForIdle(retry3Seeded.sessionId, "phase G2: turn settled after the retry install");
      const g2Slice = model.state.requests.slice(beforeG2);
      const g2Summaries = g2Slice.filter((r) => isSummaryRequest(r) && r.raw.includes("RETRY3-USER"));
      const succeededG2 = await waitForRequest((r) => r.index >= beforeG2 && !isSummaryRequest(r) && requestText(r.body).includes(HANDOFF_RETRY), "phase G2: retry summary installed and framed on the continuation", beforeG2);
      assert.ok(succeededG2, "phase G2: the retried summary reached the continuation (auto-continue, not terminal)");
      assert.ok(g2Summaries.length >= 2, `phase G2: at least the failed send plus the successful retry fired, saw ${g2Summaries.length}`);
      if (retryActivity) {
        assert.equal(retryActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "phase G2: the retrying activity stamps the raw attempt limit (3)");
        // The retrying frame carries this operation's frozen trigger
        // snapshot: the 1k resolved threshold and the seeded filler row's
        // provider usage (24400) as latest measured. Assert exact values,
        // not digit shapes. (G1 is a different operation; its snapshot is
        // never compared against this one's.)
        assert.equal(retryActivity.thresholdTokens, "1000", `phase G2: retrying snapshot keeps the resolved 1k threshold, saw ${retryActivity.thresholdTokens}`);
        assert.ok(/^\d+$/.test(retryActivity.estimatedContextTokens ?? "") && Number(retryActivity.estimatedContextTokens) >= 1000, `phase G2: retrying estimated context is at/above the threshold, saw ${retryActivity.estimatedContextTokens}`);
        assert.equal(retryActivity.latestMeasuredContextTokens, "24400", `phase G2: retrying latest measured is the seeded filler row's provider usage (24400), saw ${retryActivity.latestMeasuredContextTokens}`);
        assert.ok(/trigger threshold/i.test(retryActivity.triggerText ?? "") && /estimated request context/i.test(retryActivity.triggerText ?? "") && /latest measured 24\.4K/i.test(retryActivity.triggerText ?? ""), `phase G2: retrying snapshot line labels threshold, estimated context, and latest measured, saw ${JSON.stringify(retryActivity.triggerText)}`);
        // Retry consistency within this operation: when both frames were
        // captured under the same operationId, the snapshot must be frozen.
        if (genActivityG2 && genActivityG2.operationId && genActivityG2.operationId === retryActivity.operationId) {
          assert.equal(retryActivity.thresholdTokens, genActivityG2.thresholdTokens, "phase G2: retry restates the generating frame's thresholdTokens within the same operation");
          assert.equal(retryActivity.estimatedContextTokens, genActivityG2.estimatedContextTokens, "phase G2: retry restates the generating frame's estimatedContextTokens within the same operation");
          assert.equal(retryActivity.latestMeasuredContextTokens, genActivityG2.latestMeasuredContextTokens, "phase G2: retry restates the generating frame's latestMeasuredContextTokens within the same operation");
        }
      }
      await assertNoLiveHandoffActivity(driver, "phase G2 after install");
      await installClipboardRecorder(driver);
      await waitFor(async () => (await renderedHandoffRows(driver)).length >= 1, 30_000, "phase G2: success row rendered after retry install");
      const detailG2 = await driver.sessionDetail(retry3Seeded.sessionId);
      const rowG2 = (await renderedHandoffRows(driver)).find((r) => r.generation === "1");
      assert.ok(rowG2, "phase G2: a generation-1 row is drawn");
      assert.equal(rowG2.checkpointId, detailG2.compaction?.id, "phase G2: the row anchors at the durable checkpoint id");
      const expandedG2 = await expandHandoffSummary(driver, { checkpointId: detailG2.compaction?.id, generation: 1, strongMarker: "MH-RETRY-STRONG" });
      assert.ok(expandedG2.text.includes(HANDOFF_RETRY.replaceAll("**", "")), "phase G2: the expanded row renders the plain visible retried summary (markdown markers stripped)");
      runResult.phases.retrying = { summaries: g2Summaries.length, retryActivitySeen: Boolean(retryActivity), retryActivity, continuedIndex: succeededG2.index, retry3Summaries };
    }
    exceptions.push(...driver.exceptions);
  } finally {
    held3Gate.release();
    await driver.stop();
  }

  assert.deepEqual(exceptions, [], "the renderer raised no exception during the run");
  assert.deepEqual(model.state.errors.map(String), [], "the scripted model saw no unanswerable request");
  runResult.phases.requests = { total: model.state.requests.length, summaries: model.state.requests.filter(isSummaryRequest).length, summaryCalls, taskCalls };
}

main()
  .then(() => {
    console.log(`RESULT ${JSON.stringify({
      ...captureProvenance({ scenario: SCENARIO, root, tree: tree ?? requireRunnableTree(), paths }),
      status: "PASS",
      evidence: runResult,
    })}`);
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 5).join(" | ") : String(error);
    console.error(`RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, phases: runResult.phases })}`);
    // Always dump the recorded wire on failure: which requests reached the
    // model, which tools each offered, and the tail markers — the difference
    // between "summary never scheduled" and "summary scheduled but
    // misidentified" is visible here without a rerun.
    for (const record of model.state.requests) {
      const texts = requestText(record.body);
      console.error(`DEBUG request ${record.index} url=${record.url ?? ""} model=${record.model} tools=${(record.toolNames ?? []).join(",")}`);
      console.error(`DEBUG   summary=${isSummaryRequest(record)} system=${JSON.stringify((record.systemText ?? "").slice(0, 120))}`);
      for (const marker of [PRE_REPLY, HANDOFF_ONE, HANDOFF_TWO, BIG2_MARKER, "[Context handoff required]", "MainHandoff"]) {
        if (texts.includes(marker)) console.error(`DEBUG   has ${JSON.stringify(marker)} x${count(texts, marker)}`);
      }
      (record.body.messages ?? []).forEach((m, i) => {
        console.error(`DEBUG   msg[${i}] role=${m.role} :: ${JSON.stringify(m).slice(0, 260)}`);
      });
    }
    console.error(`DEBUG model errors: ${model.state.errors.map(String).join(" | ") || "(none)"}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { held3Gate.release(); } catch { /* already released */ }
    try { await driver?.stop(); } catch { /* teardown must not mask the result */ }
    try { server.closeAllConnections?.(); await new Promise((done) => server.close(done)).catch(() => undefined); } catch { /* same */ }
    removeTaskflowWorkspace(paths);
  });
