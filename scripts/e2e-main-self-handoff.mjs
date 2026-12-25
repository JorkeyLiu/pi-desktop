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
//   D. Manual generic rebuilds end to end: task_flow then message_flow
//      requests reach the model with their notices and this turn's
//      prompt, and BOTH exclude the framed handoff injection — the
//      summary lives only in the handoff checkpoint's retained tail,
//      never in a raw row a rebuild projects (see phase D rationale).
//   E. Restart/resume: quit + relaunch on the same data/profile; the
//      installed message_flow projection still reaches the model.
//   F. Off + delegate: with the setting Off, no summary request fires;
//      the main model delegates via Task and answers from the report.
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
  assertNoModelHandoffExposure,
  isSummaryRequest,
} from "./e2e/context-lifecycle/fixture.mjs";
import {
  awaitCheckpoint,
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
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
const PRE_REPLY = "PRE-HANDOFF-REPLY: initial big-history reply before the boundary summary.";
const CONTINUED_ONE = "CONTINUED-AFTER-HANDOFF-ONE: replying on the rebuilt context.";
const BIG2_MARKER = "BIG2-PROMPT: second oversized turn for the repeated-handoff boundary.";
const DELEGATE_REPORT = "DELEGATE-REPORT-MARKER: notes.txt says the fixture note.";
const ORDINARY_RESULT = "ORDINARY-RESULT-BODY: the raw notes file contents.";
const NOTICE_OPEN = "[runtime context notice]";
const MESSAGE_NOTICE = "rebuilt deterministically as message flow";
const TASK_NOTICE = "rebuilt deterministically as task flow";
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
    summaryCalls += 1;
    // The first summary authors HANDOFF_ONE; any later boundary authors
    // HANDOFF_TWO. The BIG2 ordinary context already carries ONE in its
    // serialized history when the second summary fires.
    return { text: summaryCalls === 1 ? HANDOFF_ONE : HANDOFF_TWO };
  }
  // Phase C real work: after the first install, the BIG2 turn does real
  // tool calls (the shared no-progress safeguard rearms the boundary only
  // after progress). Read notes.txt twice on the BIG2 turn.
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
  runResult.seeded = { handoff: seeded, delegate: delegateSeeded };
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

    // ---------------- D. manual generic rebuilds replace the projection
    // Retained/excluded semantics, adapted to the runtime-owned shape
    // (grounded in `context-checkpoint-preparation.ts`):
    // - `prepareMainHandoff` files the summary ONLY as the final user
    //   message of the handoff checkpoint's retained tail (after the
    //   message-flow projection and its boundary notice); `details`
    //   carry identity only (`{version, generation}`), and the text is
    //   never a raw transcript row.
    // - That checkpoint is `strategy: "task_flow"` with
    //   `rebuildMode: "message_flow"`, so in the shared lifecycle it is
    //   a rebuild node, NOT the baseline (baseline = latest real
    //   compaction, `summary`/`fresh_window` only; none exists here).
    // - `prepareRebuild` (either manual mode) projects the raw window
    //   after the baseline plus the baseline's own view, then its
    //   notice — it never re-appends a prior checkpoint's retained
    //   tail. The framed injection therefore belongs to the handoff
    //   checkpoint alone: BOTH manual rebuilds exclude it.
    // The retired protocol differed (task flow retained the
    // model-authored prose generically, message flow excluded it)
    // because that prose WAS raw transcript text. What is preserved
    // here is the underlying rule: a manual rebuild replaces the
    // projection in force, built from raw rows after the baseline —
    // and the summary, not being one, does not survive either mode.
    const summariesBeforeD = summaryCalls;
    await driver.openContextInspector();
    const eventsBeforeTask = (await driver.compactionEvents()).length;
    const switchedTask = await driver.selectContextRebuildMode("task_flow");
    assert.equal(switchedTask.mode, "task_flow", "phase D: panel switches to task_flow");
    await driver.rebuildFromContextPanel();
    await awaitCheckpoint(driver, { sinceIndex: eventsBeforeTask, strategy: "task_flow", label: "phase D manual task_flow rebuild", mode: "task_flow" });
    const beforeTaskReq = model.state.requests.length;
    await prompt(driver, sessionId, "After the manual task rebuild.", "phase D task-flow turn");
    const taskReq = await waitForRequest((r) => requestText(r.body).includes(TASK_NOTICE), "phase D: task-flow request reached the model", beforeTaskReq);
    assert.ok(!requestText(taskReq.body).includes(HANDOFF_TWO), "phase D: manual task_flow rebuild excludes the handoff injection (it lives only in the handoff checkpoint's retained tail, never in a raw row)");
    assert.ok(!requestText(taskReq.body).includes("[main-session handoff"), "phase D: no framed handoff injection rides the task-flow rebuild");
    assert.ok(requestText(taskReq.body).includes("After the manual task rebuild."), "phase D: the task-flow request carries this turn's prompt verbatim");
    assertNoModelHandoffExposure(model.state.requests.slice(beforeTaskReq), "phase D task-flow");

    await driver.openContextInspector();
    await driver.selectContextRebuildMode("message_flow");
    const eventsBeforeMessage = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    await awaitCheckpoint(driver, { sinceIndex: eventsBeforeMessage, strategy: "task_flow", label: "phase D manual message_flow rebuild", mode: "message_flow" });
    const beforeMessageReq = model.state.requests.length;
    await prompt(driver, sessionId, "After the manual message rebuild.", "phase D message-flow turn");
    const messageReq = await waitForRequest((r) => requestText(r.body).includes(MESSAGE_NOTICE), "phase D: message-flow request reached the model", beforeMessageReq);
    assert.ok(!requestText(messageReq.body).includes(HANDOFF_TWO), "phase D: manual message_flow rebuild excludes the handoff injection (same retained-tail-only home as task_flow)");
    assert.ok(!requestText(messageReq.body).includes("[main-session handoff"), "phase D: no framed handoff injection rides the message-flow rebuild");
    assert.ok(requestText(messageReq.body).includes("After the manual message rebuild."), "phase D: the message-flow request carries this turn's prompt verbatim");
    assertNoModelHandoffExposure(model.state.requests.slice(beforeMessageReq), "phase D message-flow");
    assert.equal(summaryCalls, summariesBeforeD, "phase D: manual rebuilds fire no isolated summary");
    runResult.phases.manualRebuilds = { taskIndex: taskReq.index, messageIndex: messageReq.index, handoffTwoExcludedByTaskFlow: !requestText(taskReq.body).includes(HANDOFF_TWO), handoffTwoExcludedByMessageFlow: !requestText(messageReq.body).includes(HANDOFF_TWO) };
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
    assert.equal(detail.compaction?.details?.rebuildMode, "message_flow", "phase E: installed projection survives the restart");
    const beforeRestartReq = model.state.requests.length;
    await prompt(driver, sessionId, "After the restart.", "phase E resumed turn");
    const resumed = await waitForRequest((r) => requestText(r.body).includes(MESSAGE_NOTICE), "phase E: resumed request uses the installed message-flow projection", beforeRestartReq);
    runResult.phases.restartResume = { checkpoint: detail.compaction?.id ?? null, requestIndex: resumed.index };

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
    try { await driver?.stop(); } catch { /* teardown must not mask the result */ }
    try { server.closeAllConnections?.(); await new Promise((done) => server.close(done)).catch(() => undefined); } catch { /* same */ }
    removeTaskflowWorkspace(paths);
  });
