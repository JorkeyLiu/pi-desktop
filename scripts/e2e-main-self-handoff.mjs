#!/usr/bin/env node
// E2E-MAIN-SELF-HANDOFF-model-authored: the real built Desktop (hidden window
// via the harness `e2eEnv()`), preload IPC, Host SQLite and agent sidecar,
// with one loopback scripted OpenAI-compatible model as the only model
// boundary. No real provider, paid account, user desktop instance, user
// profile, or network endpoint is touched. Every provider request the
// runtime sends is recorded and asserted on — the wire is the evidence.
//
// Settled protocol under test (core-owned runtime; this script owns only the
// harness): a threshold crossing is estimated by the runtime for the *next*
// request (not by the figure the context display shows; percent divides by
// the model's FULL configured window). At a safe turn boundary the runtime
// transiently asks the main model to author its own handoff; the model
// submits it by calling the final-turn-end `MainHandoff` tool with
// `{ handoff: string }`. The next provider context is the generic
// message-flow projection plus the latest handoff injection — no
// MainHandoff-specific projector, no automatic summary. The submitted text
// is ordinary assistant prose: a later generic task-flow rebuild retains it,
// a generic message-flow rebuild excludes it (absent a user cutoff).
//
// Phases:
//   A. Settings user path: Settings → Agent → Main-session self-handoff row
//      (primary area, above the subagent execution section): default Off,
//      pick Context size, set 1k tokens, saved section read back over IPC.
//   B. Trigger + submit + continuation: a turn over the seeded history
//      replies, the boundary ask presents `MainHandoff`, the scripted model
//      calls it with HANDOFF_ONE, and the next request carries the
//      message-flow notice + HANDOFF_ONE with no raw tool receipts.
//   C. Repeated handoff: a second oversized prompt re-fires the boundary;
//      the model submits HANDOFF_TWO and the following request carries TWO
//      as the latest injection (ONE never rides in the same injection).
//   D. Manual generic rebuilds: task_flow retains the handoff prose;
//      message_flow excludes it.
//   E. Restart/resume: quit + relaunch on the same data/profile; the
//      installed message_flow projection still reaches the model.
//   F. Running delegate delivery (practical): with the setting back Off, the
//      main model delegates via Task; the delegate's report is delivered as
//      a tool result and the main model answers from it.
//
// The `MainHandoff` tool name/argument and the `mainSelfHandoff` setting are
// the core contract this harness consumes; if the core ask-event shape
// differs (e.g. an injected user turn instead of a transient tool), the
// script's `adapt` point is the `respond` callback below — record the
// adaptation in the delivery report, do not weaken the wire assertions.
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

const SCENARIO = "E2E-MAIN-SELF-HANDOFF-model-authored";
const SETTINGS_GET = "window.piDesktop.channels.invoke.settingsGet";
const root = repositoryRoot();
const keep = process.env.PI_MAINHANDOFF_KEEP === "1";
const paths = createTaskflowWorkspace("pi-main-self-handoff", keep);
const runResult = { scenario: SCENARIO, phases: {} };

const EARLY_USER = "EARLY-USER: start the main handoff fixture and read notes.txt.";
const SECOND_USER = "SECOND-USER: continue the main handoff fixture task.";
const HANDOFF_ONE = "HANDOFF-ONE-MARKER: first model-authored handoff; notes.txt was read and the rebuild fixture is midway.";
const HANDOFF_TWO = "HANDOFF-TWO-MARKER: second model-authored handoff; supersedes the first.";
const PRE_REPLY = "PRE-HANDOFF-REPLY: initial big-history reply before the boundary ask.";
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

let handoffCalls = 0;
let taskCalls = 0;
let big2ReadCalls = 0;

/**
 * The transient boundary-ask signal. `MainHandoff` is declared on every
 * request while the setting is enabled, so tool presence alone is NOT an
 * ask: only the `[Context handoff required]` user text marks the request
 * the runtime parked for a submission.
 */
const ASK_TEXT = "[Context handoff required]";

/**
 * The scripted model. Decision order is deliberate: submit only on a
 * request carrying the transient ask text, never on prompt text alone.
 */
function respond(record) {
  const raw = record.raw;
  const lastUser = lastUserText(record);
  if (raw.includes(ASK_TEXT)) {
    if (raw.includes(PRE_REPLY) && !raw.includes(HANDOFF_ONE)) {
      handoffCalls += 1;
      return { calls: [{ id: `mh-call-${handoffCalls}`, name: "MainHandoff", args: { handoff: HANDOFF_ONE } }] };
    }
    if (raw.includes(BIG2_MARKER) && !raw.includes(HANDOFF_TWO)) {
      handoffCalls += 1;
      return { calls: [{ id: `mh-call-${handoffCalls}`, name: "MainHandoff", args: { handoff: HANDOFF_TWO } }] };
    }
  }
  // Phase C real work: the second boundary re-ask is rearmed only after
  // real tool calls land following the first install (the shared
  // no-progress safeguard). Read notes.txt twice on the BIG2 turn before
  // the model may submit the second handoff.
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
    const description = await driver.evaluate(
      `document.querySelector('[data-testid="main-self-handoff-section"] button.ui-help-icon')?.getAttribute("aria-label") ?? ""`,
    );
    assert.ok(description.includes("write its own handoff"), "section copy states the model-authored protocol");
    assert.ok(description.includes("No summary is generated for you"), "section copy states no automatic summary");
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

    // ---------------- B. trigger + submit + continuation
    const beforeB = model.state.requests.length;
    await prompt(driver, sessionId, "Continue the main handoff fixture task.", "phase B first turn");
    // The boundary ask: a request offering MainHandoff after PRE_REPLY.
    const ask = await waitForRequest(
      (r) => (r.toolNames ?? []).includes("MainHandoff") && requestText(r.body).includes(PRE_REPLY),
      "phase B: transient boundary ask offered MainHandoff",
      beforeB,
    );
    // The post-install request is the first carrying the FRAMED injection.
    // (The pre-install request already carries the text as assistant prose
    // plus the call's own arguments; matching the raw marker would stop
    // there and never observe the installation.)
    const continued = await waitForRequest(
      (r) => requestText(r.body).includes("[main-session handoff"),
      "phase B: post-handoff request carries the framed injection",
      beforeB,
    );
    const continuedText = requestText(continued.body);
    const framedInjections = (continued.body.messages ?? []).filter((m) => JSON.stringify(m).includes("[main-session handoff"));
    assert.equal(framedInjections.length, 1, "phase B: exactly one framed handoff injection rides the continuation");
    assert.equal(framedInjections[0].role, "user", "phase B: the injection rides the user role, transiently");
    assert.ok(JSON.stringify(framedInjections[0]).includes(HANDOFF_ONE), "phase B: the framed injection carries the submitted text");
    const userCarriers = (continued.body.messages ?? []).filter((m) => m.role === "user" && JSON.stringify(m).includes(HANDOFF_ONE));
    assert.equal(userCarriers.length, 1, "phase B: no second user message carries the handoff text (injection is not duplicated into raw history)");
    assert.ok(continuedText.includes(MESSAGE_NOTICE), "phase B: continuation uses the generic message-flow projection");
    assert.equal(count(continuedText, NOTICE_OPEN), 1, "phase B: exactly one boundary notice");
    assert.ok(!continuedText.includes(ORDINARY_RESULT), "phase B: raw tool result body is dropped by message flow");
    runResult.phases.triggerSubmitContinue = {
      askIndex: ask.index,
      continuedIndex: continued.index,
      handoffCalls,
      messages: (continued.body.messages ?? []).length,
    };

    // ---------------- C. repeated handoff: latest injection only
    const beforeC = model.state.requests.length;
    await prompt(driver, sessionId, `${BIG2_MARKER}\n${"SECOND-BIG-BODY: ".repeat(600)}`, "phase C second turn");
    const second = await waitForRequest(
      (r) => requestText(r.body).includes("[main-session handoff 2]"),
      "phase C: request after the second handoff carries the generation-2 framed injection",
      beforeC,
    );
    const secondText = requestText(second.body);
    assert.ok(secondText.includes(MESSAGE_NOTICE), "phase C: still the generic message-flow projection");
    const framed = (second.body.messages ?? []).filter((m) => JSON.stringify(m).includes("[main-session handoff"));
    assert.equal(framed.length, 1, "phase C: exactly one framed injection rides the second continuation");
    assert.ok(JSON.stringify(framed[0]).includes(HANDOFF_TWO), "phase C: the framed injection is the latest handoff");
    assert.ok(!JSON.stringify(framed[0]).includes(HANDOFF_ONE), "phase C: the latest-only injection never restates the superseded handoff");
    const carryingOne = (second.body.messages ?? []).filter((m) => JSON.stringify(m).includes(HANDOFF_ONE));
    const carryingBoth = (second.body.messages ?? []).filter((m) => {
      const text = JSON.stringify(m);
      return text.includes(HANDOFF_ONE) && text.includes(HANDOFF_TWO);
    });
    assert.equal(carryingBoth.length, 0, "phase C: no single injected message carries both handoffs (latest only)");
    runResult.phases.repeatedHandoff = {
      index: second.index,
      handoffOneMessages: carryingOne.length,
      handoffOneInFramedInjection: JSON.stringify(framed[0]).includes(HANDOFF_ONE),
      handoffTwoCount: count(secondText, HANDOFF_TWO),
      handoffCalls,
    };

    // ---------------- D. manual generic rebuilds retain / exclude prose
    await driver.openContextInspector();
    const eventsBeforeTask = (await driver.compactionEvents()).length;
    const switchedTask = await driver.selectContextRebuildMode("task_flow");
    assert.equal(switchedTask.mode, "task_flow", "phase D: panel switches to task_flow");
    await driver.rebuildFromContextPanel();
    await awaitCheckpoint(driver, { sinceIndex: eventsBeforeTask, strategy: "task_flow", label: "phase D manual task_flow rebuild", mode: "task_flow" });
    const beforeTaskReq = model.state.requests.length;
    await prompt(driver, sessionId, "After the manual task rebuild.", "phase D task-flow turn");
    const taskReq = await waitForRequest((r) => requestText(r.body).includes(TASK_NOTICE), "phase D: task-flow request reached the model", beforeTaskReq);
    assert.ok(requestText(taskReq.body).includes(HANDOFF_TWO), "phase D: generic task rebuild retains the handoff prose");

    await driver.openContextInspector();
    await driver.selectContextRebuildMode("message_flow");
    const eventsBeforeMessage = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    await awaitCheckpoint(driver, { sinceIndex: eventsBeforeMessage, strategy: "task_flow", label: "phase D manual message_flow rebuild", mode: "message_flow" });
    const beforeMessageReq = model.state.requests.length;
    await prompt(driver, sessionId, "After the manual message rebuild.", "phase D message-flow turn");
    const messageReq = await waitForRequest((r) => requestText(r.body).includes(MESSAGE_NOTICE), "phase D: message-flow request reached the model", beforeMessageReq);
    assert.ok(!requestText(messageReq.body).includes(HANDOFF_TWO), "phase D: generic message rebuild excludes the handoff prose");
    runResult.phases.manualRebuilds = { taskIndex: taskReq.index, messageIndex: messageReq.index };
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
    // delivery as a tool result. MainHandoff must not be on offer: the
    // setting is off for this phase.
    const delegateReq = await waitForRequest(
      (r) => lastUserText(r).includes(DELEGATE_BRIEF),
      "phase F: delegate request carrying the brief reached the model",
      beforeDelegate,
    );
    const delivered = await waitForRequest(
      (r) => r.index > delegateReq.index && requestText(r.body).includes(DELEGATE_REPORT) && !(r.toolNames ?? []).includes("MainHandoff"),
      "phase F: delegate report delivered to the main model",
      beforeDelegate,
    );
    runResult.phases.delegateDelivery = {
      settingOff: (await savedMainSetting(driver))?.kind ?? null,
      delegateIndex: delegateReq.index,
      deliveredIndex: delivered.index,
      taskCalls,
    };
    exceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  assert.deepEqual(exceptions, [], "the renderer raised no exception during the run");
  assert.deepEqual(model.state.errors.map(String), [], "the scripted model saw no unanswerable request");
  runResult.phases.requests = { total: model.state.requests.length, handoffCalls, taskCalls };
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
    // between "ask never scheduled" and "ask scheduled but not offered" is
    // visible here without a rerun.
    for (const record of model.state.requests) {
      const texts = requestText(record.body);
      console.error(`DEBUG request ${record.index} url=${record.url ?? ""} model=${record.model} tools=${(record.toolNames ?? []).join(",")}`);
      console.error(`DEBUG   msgs=${(record.body.messages ?? []).length} roles=${(record.body.messages ?? []).map((m) => m.role).join(",")}`);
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
