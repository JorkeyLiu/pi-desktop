#!/usr/bin/env node
// Context causal order in a real Electron window: main-session steal above
// the steer that consumed it, the batched child reply behind both queued
// steers, and the same order after reopen + full restart.
//
// Real: built Desktop renderer + Electron Main + Rust host-core + agent
// sidecar, driven through the shared taskflow CDP driver (hidden window,
// temporary HOME/data/profile/project, loopback-only model fixture — no
// real provider, paid API, credential, user profile, or running instance).
// The only mocked boundary is the model transport: one OpenAI-compatible
// SSE fixture that scripts the parent's Task / TaskSteer / TaskWait calls
// and the child's replies, holding individual streams open at explicit
// gates so the window can be observed mid-generation. No production test
// hooks are added; child steering itself is model-owned (`TaskSteer`),
// exactly as in production — the subagent tab has no steer composer.
//
// Evidence level: LIVE window (composer prompts, live envelopes, DOM
// order while streams are held), not a cold fixture read and not SSR.
// Runtime-loop unit tests already prove the allocator identities; this
// scenario proves the rendered + persisted + relaunched order matches.
//
// Run from the worktree root after `pnpm build:js` + desktop build +
// `cargo build -p host-core --locked`:
//   node scripts/e2e-context-causal-order.mjs
//   node scripts/e2e-context-causal-order.mjs --check   (no Electron/host)
// Env: PI_CAUSAL_KEEP=1 keep temp root; PI_DESKTOP_HOST_BIN override host;
// PI_CAUSAL_BASE_REF pin reported base. Exit 0 + RESULT JSON line on PASS.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repositoryRoot } from "./e2e/boot.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requireRunnableTree,
  seedSession,
} from "./e2e/taskflow-harness.mjs";
import { waitFor } from "./e2e/wait.mjs";

const SCENARIO = "E2E-CONTEXT-CAUSAL-ORDER-real-window";
const PROMPT_A = "CAUSAL-A: start the child and wait for it.";
const CHILD_TASK = "CAUSAL-CHILD-TASK: report the fixture file contents.";
const CHILD_REPLY_0 = "CAUSAL-CHILD-REPLY-0: first child report.";
const STEER_A = "CAUSAL-STEER-A: check the second file too.";
const STEER_B = "CAUSAL-STEER-B: also check the third file.";
const CHILD_REPLY_FINAL = "CAUSAL-CHILD-REPLY-FINAL: answer to the batched steers.";
const STEER_MAIN = "CAUSAL-STEER-MAIN: parent, change course now.";
const PARENT_STEER_REPLY = "CAUSAL-PARENT-REPLY-TO-STEER: course changed.";
const PARENT_FINAL = "CAUSAL-PARENT-FINAL: child report integrated.";
const TASK_CALL_ID = "causal-task-1";
const WAIT_CALL_ID = "causal-wait-1";

// ---------------------------------------------------------------- fixture
// Parent requests carry the Task toolset; child requests do not. The
// parent script is a content state machine over the request it receives,
// so no request count is assumed. Streams can be held by label.
function createCausalModelFixture() {
  const requests = [];
  const failures = [];
  const held = new Map(); // label -> release()
  let holdArmedFor = null;
  let delegationId = null;
  let seq = 0;

  const flat = (payload) => JSON.stringify(payload.messages ?? []);
  const lastUserText = (payload) => {
    const users = (payload.messages ?? []).filter((m) => m.role === "user");
    const last = users.at(-1);
    if (!last) return "";
    return typeof last.content === "string"
      ? last.content
      : (Array.isArray(last.content) ? last.content : []).map((p) => p.text ?? "").join("\n");
  };
  const isParent = (payload) =>
    (payload.tools ?? []).some((t) => t.function?.name === "Task");

  function sse(res, model, delta, finish) {
    const body = `data: ${JSON.stringify({
      id: `causal-${++seq}`, object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
    res.write(body);
  }
  function replyText(res, model, text, label) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    sse(res, model, { role: "assistant", content: text }, null);
    const finish = () => { sse(res, model, {}, "stop"); res.end("data: [DONE]\n\n"); };
    if (label && holdArmedFor === label) {
      holdArmedFor = null;
      held.set(label, finish);
      res.on("close", () => held.delete(label));
    } else finish();
  }
  function replyToolCalls(res, model, calls) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    sse(res, model, {
      role: "assistant",
      tool_calls: calls.map((c, index) => ({
        index, id: c.id, type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      })),
    }, null);
    sse(res, model, {}, "tool_calls");
    res.end("data: [DONE]\n\n");
  }
  const toolCall = (id, name, args) => ({ id, name, args });

  function parentScript(payload, res) {
    const text = flat(payload);
    const started = text.match(/Delegation ([^"\s]+) started:/);
    if (started) delegationId = started[1];
    if (text.includes(STEER_MAIN)) {
      replyText(res, payload.model, PARENT_STEER_REPLY, "parent-steer-reply");
    } else if (text.includes(CHILD_REPLY_FINAL) && /tool/i.test(text)) {
      replyText(res, payload.model, PARENT_FINAL, null);
    } else if (delegationId && text.includes("Delegation ") && !text.includes("TaskSteer")) {
      replyToolCalls(res, payload.model, [
        toolCall("causal-steer-1", "TaskSteer", { delegationId, message: STEER_A }),
        toolCall("causal-steer-2", "TaskSteer", { delegationId, message: STEER_B }),
      ]);
    } else if (text.includes(STEER_A) && text.includes(STEER_B)) {
      replyToolCalls(res, payload.model, [
        toolCall(WAIT_CALL_ID, "TaskWait", {}),
      ]);
    } else if (text.includes(PROMPT_A)) {
      replyToolCalls(res, payload.model, [
        toolCall(TASK_CALL_ID, "Task", {
          agent: "general", description: "causal fixture child", task: CHILD_TASK,
        }),
      ]);
    } else {
      replyText(res, payload.model, PARENT_FINAL, null);
    }
  }

  function childScript(payload, res) {
    const last = lastUserText(payload);
    // The batched request ends with steer B (the latest queued steer), so
    // its reply is the final one; hold it so the window can be observed
    // mid-generation behind both steer echoes.
    if (last.includes(STEER_B)) replyText(res, payload.model, CHILD_REPLY_FINAL, "child-reply-final");
    else replyText(res, payload.model, CHILD_REPLY_0, "child-reply-0");
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "taskflow-fixture", object: "model" }] }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      const parent = isParent(payload);
      requests.push({ parent, payload });
      if (parent) parentScript(payload, res); else childScript(payload, res);
    } catch (error) {
      failures.push(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    }
  });

  return {
    server, requests, failures,
    get delegationId() { return delegationId; },
    armHold(label) { holdArmedFor = label; },
    release(label) {
      const finish = held.get(label);
      assert(finish, `fixture hold ${label} is not open`);
      held.delete(label);
      finish();
    },
    async close() {
      for (const finish of held.values()) { try { finish(); } catch { /* closing */ } }
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done)).catch(() => undefined);
    },
  };
}

const childRequests = (fixture) => fixture.requests.filter((r) => !r.parent);
const parentRequests = (fixture) => fixture.requests.filter((r) => r.parent);
const reqText = (r) => JSON.stringify(r.payload.messages ?? []);

// ---------------------------------------------------------------- DOM reads
function mainOrderExpr() {
  return `(() => {
    const scroller = document.querySelector('[data-scroll-owner="transcript"]');
    if (!scroller) return null;
    const tokens = [];
    for (const node of scroller.querySelectorAll('[data-message-id]')) {
      const text = node.textContent ?? '';
      let tok = null;
      if (node.querySelector('button.subagent-task-card')) tok = 'task';
      else if (text.includes(${JSON.stringify(PROMPT_A)})) tok = 'userA';
      else if (text.includes(${JSON.stringify(STEER_MAIN)})) tok = 'steerMain';
      else if (text.includes(${JSON.stringify(PARENT_STEER_REPLY)})) tok = 'replySteer';
      else if (text.includes(${JSON.stringify(PARENT_FINAL)})) tok = 'parentFinal';
      if (tok) tokens.push(tok);
    }
    return tokens;
  })()`;
}

function subagentOrderExpr() {
  return `(() => {
    const list = document.querySelector('.subagent-transcript-list');
    if (!list) return null;
    const tokens = [];
    for (const node of list.querySelectorAll('[data-message-id]')) {
      const text = node.textContent ?? '';
      let tok = null;
      if (text.includes(${JSON.stringify(CHILD_REPLY_FINAL)})) tok = 'replyFinal';
      else if (text.includes(${JSON.stringify(CHILD_REPLY_0)})) tok = 'reply0';
      else if (text.includes(${JSON.stringify(STEER_B)})) tok = 'steerB';
      else if (text.includes(${JSON.stringify(STEER_A)})) tok = 'steerA';
      else if (text.includes(${JSON.stringify(CHILD_TASK)})) tok = 'prompt';
      if (tok) tokens.push(tok);
    }
    const footer = document.querySelector('[data-testid="subagent-panel-footer"]');
    return {
      tokens,
      promptPresent: tokens.includes('prompt'),
      stopPresent: Boolean(footer?.querySelector('button.stop-btn')),
      liveActivity: Boolean(document.querySelector('[data-testid="subagent-live-activity"]')),
      hydrationState: list.getAttribute('data-hydration-state'),
    };
  })()`;
}

function idx(order, tok) { return order.indexOf(tok); }
function assertSubsequence(order, expected, label) {
  let at = -1;
  for (const tok of expected) {
    const found = order.indexOf(tok, at + 1);
    assert(found > at, `${label}: ${tok} must follow ${expected.slice(0, expected.indexOf(tok)).join(" < ")} (order: ${order.join(",")})`);
    at = found;
  }
}
const byText = (rows, needle) => rows.find((r) => JSON.stringify(r.content ?? "").includes(needle));
const posOf = (row) => {
  assert(row?.canonicalPosition, `row ${row?.id} serves canonicalPosition (${JSON.stringify(row)})`);
  return [row.canonicalPosition.anchor, row.canonicalPosition.local];
};
function assertPosLess(a, b, label) {
  const [aa, al] = posOf(a); const [ba, bl] = posOf(b);
  assert(aa < ba || (aa === ba && al < bl), `${label}: (${aa},${al}) must sort before (${ba},${bl})`);
}

// ------------------------------------------------------------------ check
function runCheck() {
  const root = repositoryRoot();
  const tab = readFileSync(join(root, "apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx"), "utf8");
  const toolRow = readFileSync(join(root, "apps/desktop/src/features/chat/transcript/ToolRow.tsx"), "utf8");
  const taskCard = readFileSync(join(root, "apps/desktop/src/features/chat/transcript/SubagentTaskCard.tsx"), "utf8");
  assert(tab.includes("subagent-transcript-tab"), "tab testid present in source");
  assert(tab.includes("subagent-live-activity"), "live activity marker present");
  assert(tab.includes("SubagentStopButton"), "stop button present");
  assert(toolRow.length > 0, "tool row source readable");
  assert(taskCard.includes("subagent-task-card"), "task card selector present");
  const probe = { messages: [{ role: "user", content: CHILD_TASK }] };
  assert(!JSON.stringify([PROMPT_A, STEER_A, STEER_B, STEER_MAIN]).includes(CHILD_TASK), "tokens distinct");
  assert(probe.messages[0].role === "user", "probe shape");
  console.log(`CHECK_OK ${JSON.stringify({ scenario: SCENARIO, selectorsVerifiedInSource: true, note: "no Electron or host spawned" })}`);
}

// ------------------------------------------------------------------- main
async function main() {
  if (process.platform === "win32") {
    throw new Error("requires Linux/macOS HOME isolation; no Host started on win32");
  }
  const phases = {};
  const tree = requireRunnableTree();
  const fixture = createCausalModelFixture();
  await new Promise((done) => fixture.server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${fixture.server.address().port}/v1`;
  const paths = createTaskflowWorkspace("pi-context-causal", process.env.PI_CAUSAL_KEEP === "1");
  let driver = null;
  const launch = async () => {
    driver = await createDesktopDriver({ tree, paths, windowKey: "CAUSALORD" });
    await driver.launch();
    await driver.assertHiddenWindow("causal-order startup");
  };
  const stopDriver = async () => { await driver?.stop(); driver = null; };

  try {
    const { sessionId } = await seedSession({
      hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir,
      modelBaseUrl: baseUrl, title: "Context causal order fixture", rows: [],
    });
    phases.seeded = { sessionId };
    await launch();
    await driver.selectSession(sessionId);

    // Envelope recorder at the real preload boundary (identities, not DOM).
    await driver.evaluate(`(() => {
      window.__CAUSAL_ENV__ = [];
      window.__CAUSAL_UNSUB__?.();
      window.__CAUSAL_UNSUB__ = window.piDesktop.on(
        window.piDesktop.channels.event.agentMessage, (envelope) => {
          if (!envelope || envelope.sessionId !== ${JSON.stringify(sessionId)}) return;
          const event = envelope.event || {};
          const m = event.message || {};
          const text = typeof m.content === 'string' ? m.content
            : Array.isArray(m.content) ? m.content.map(b => b?.text ?? '').join('')
            : (typeof event.deltaText === 'string' ? event.deltaText : '');
          window.__CAUSAL_ENV__.push({
            type: event.type, role: m.role ?? null, messageId: m.id ?? null,
            toolName: m.toolName ?? event.toolName ?? null,
            toolCallId: m.toolCallId ?? event.toolCallId ?? null,
            parentToolCallId: envelope.parentToolCallId ?? null,
            contextInputId: envelope.contextInputId ?? null,
            announceOrder: envelope.announceOrder ?? m.announceOrder ?? null,
            contextAnchor: envelope.contextAnchor ?? m.contextAnchor ?? null,
            text: (m.content ? text : '').slice(0, 120),
          });
        });
      return true;
    })()`);
    const envelopes = () => driver.evaluate(`window.__CAUSAL_ENV__ || []`);

    // -- A: prompt -> Task -> child first request held open.
    fixture.armHold("child-reply-0");
    await driver.sendPrompt(PROMPT_A);
    await waitFor(() => childRequests(fixture).length >= 1, 90_000, "child first request reached fixture");
    await waitFor(async () => {
      const order = await driver.evaluate(mainOrderExpr());
      return order && idx(order, "userA") >= 0 && idx(order, "task") > idx(order, "userA");
    }, 60_000, "main shows userA above the Task card");

    // Open the subagent tab while the child's first reply is held.
    await waitFor(() => driver.evaluate(
      `Boolean(document.querySelector('[data-scroll-owner="transcript"] button.subagent-task-card'))`,
    ), 60_000, "Task card clickable");
    await driver.evaluate(
      `document.querySelector('[data-scroll-owner="transcript"] button.subagent-task-card').click()`);
    await waitFor(() => driver.evaluate(
      `Boolean(document.querySelector('[data-testid="subagent-transcript-tab"]'))`,
    ), 60_000, "subagent tab opened");
    await waitFor(async () => {
      const s = await driver.evaluate(subagentOrderExpr());
      return s?.promptPresent === true;
    }, 60_000, "child prompt row rendered before first response");
    const preResponse = await driver.evaluate(subagentOrderExpr());
    phases.childPreResponse = preResponse;
    assert.equal(preResponse.stopPresent, true, "child prompt/running: emergency stop retained before first response");

    // -- Parent emits TaskSteer A then B (model-owned child steering).
    await waitFor(async () => {
      const s = await driver.evaluate(subagentOrderExpr());
      return s && idx(s.tokens, "steerA") >= 0 && idx(s.tokens, "steerB") > idx(s.tokens, "steerA");
    }, 90_000, "both child steer echoes rendered in subagent tab");
    await waitFor(() => parentRequests(fixture).some((r) => reqText(r).includes(WAIT_CALL_ID) || reqText(r).includes("TaskWait")),
      90_000, "parent parked in TaskWait");
    phases.afterSteers = await driver.evaluate(subagentOrderExpr());

    // -- Main steer while Task generation is old and parent is waiting.
    fixture.armHold("parent-steer-reply");
    await driver.sendPrompt(STEER_MAIN);
    await waitFor(() => parentRequests(fixture).some((r) => reqText(r).includes(STEER_MAIN)),
      90_000, "parent consumed the steer (fixture saw it in a request)");
    await waitFor(async () => {
      const order = await driver.evaluate(mainOrderExpr());
      return order && idx(order, "replySteer") > idx(order, "steerMain") && idx(order, "steerMain") > idx(order, "task");
    }, 60_000, "main: old Task above steer, steer reply below steer");
    const mainWhileHeld = await driver.evaluate(mainOrderExpr());
    phases.mainWhileSteerReplyHeld = mainWhileHeld;
    assertSubsequence(mainWhileHeld, ["userA", "task", "steerMain", "replySteer"], "main held order");
    fixture.release("parent-steer-reply");

    // -- Release child reply 0; the queued steers drain together into the
    // child's single next request, as separate ordered user messages.
    // Hold that batched reply open so its rendered position can be checked
    // while it streams.
    fixture.armHold("child-reply-final");
    fixture.release("child-reply-0");
    await waitFor(() => childRequests(fixture).length >= 2
      && reqText(childRequests(fixture)[1]).includes(STEER_A)
      && reqText(childRequests(fixture)[1]).includes(STEER_B),
      90_000, "child second request consumed both queued steers as one batch");
    const childReq2 = childRequests(fixture)[1];
    const steerEntries = (childReq2.payload.messages ?? []).flatMap((m, index) => {
      const text = JSON.stringify(m.content ?? "");
      return m.role === "user" && (text.includes(STEER_A) || text.includes(STEER_B))
        ? [{ index, text }] : [];
    });
    assert.equal(steerEntries.length, 2, "batch: child request 2 carries exactly two steer user messages");
    assert(steerEntries[0].text.includes(STEER_A) && !steerEntries[0].text.includes(STEER_B),
      "batch: first steer entry carries steer A only (not merged with B)");
    assert(steerEntries[1].text.includes(STEER_B) && !steerEntries[1].text.includes(STEER_A),
      "batch: second steer entry carries steer B only (not merged with A)");
    assert(steerEntries[0].index < steerEntries[1].index,
      "batch: steer A precedes steer B as separate ordered messages in the same request");
    await waitFor(async () => {
      const s = await driver.evaluate(subagentOrderExpr());
      return s && idx(s.tokens, "replyFinal") >= 0;
    }, 60_000, "batched child reply rendered");
    const childWhileFinal = await driver.evaluate(subagentOrderExpr());
    phases.childWhileFinalReplyHeld = childWhileFinal;
    console.log("CAUSAL_DIAG " + JSON.stringify({
      dom: childWhileFinal,
      envForReplyFinal: (await envelopes()).filter((e) => e.parentToolCallId === TASK_CALL_ID && (e.type.startsWith("message") || e.text.includes("CAUSAL"))),
      envForSteerB: (await envelopes()).filter((e) => e.text.includes(STEER_B)),
    }));
    assertSubsequence(childWhileFinal.tokens, ["prompt", "reply0", "steerA", "steerB", "replyFinal"], "child batched order");
    assert.equal(childWhileFinal.promptPresent, true, "prompt retained while batched reply streams");
    assert.equal(childWhileFinal.stopPresent, true, "running stop retained while batched reply streams");
    fixture.release("child-reply-final");

    // -- Batched child reply settles (already rendered while held above).
    await waitFor(async () => {
      const s = await driver.evaluate(subagentOrderExpr());
      return s && idx(s.tokens, "replyFinal") > idx(s.tokens, "steerB");
    }, 90_000, "child final reply below steer B");
    const childFinal = await driver.evaluate(subagentOrderExpr());
    phases.childFinal = childFinal;
    assertSubsequence(childFinal.tokens, ["prompt", "reply0", "steerA", "steerB", "replyFinal"], "child final order");
    await waitFor(async () => {
      const s = await driver.evaluate(subagentOrderExpr());
      return s && s.stopPresent === false;
    }, 60_000, "stop control gone after child settles");
    await driver.waitForIdle(sessionId, "session idle after child settles");
    assert.equal(childRequests(fixture).length, 2, "batch semantics: initial child request + one batched steer request (no third one-at-a-time request)");

    // -- Envelope identities (live boundary, before any restart).
    const env = await envelopes();
    const findEnv = (pred, label) => {
      const hit = env.find(pred);
      assert(hit, `envelope exists: ${label}`);
      return hit;
    };
    const userAEnv = findEnv((e) => e.role === "user" && e.text.includes(PROMPT_A) && e.type === "message_end", "userA echo");
    const steerMainEnv = findEnv((e) => e.role === "user" && e.text.includes(STEER_MAIN) && e.type === "message_end", "steer echo");
    const steerAEnv = findEnv((e) => e.parentToolCallId === TASK_CALL_ID && e.role === "user" && e.text.includes(STEER_A), "child steer A echo");
    const steerBEnv = findEnv((e) => e.parentToolCallId === TASK_CALL_ID && e.role === "user" && e.text.includes(STEER_B), "child steer B echo");
    assert.equal(userAEnv.contextInputId, null, "user input identity: echo carries no contextInputId");
    assert.equal(steerMainEnv.contextInputId, null, "steer echo carries no contextInputId");
    assert.notEqual(steerAEnv.messageId, steerBEnv.messageId, "batch: steer echoes keep distinct message identities");
    const taskEnd = findEnv((e) => !e.parentToolCallId && e.type === "tool_end" && e.toolCallId === TASK_CALL_ID, "Task tool_end");
    assert.equal(taskEnd.contextInputId, `message:${userAEnv.messageId}`, "Task generation anchored to user A");
    const steerReplyStart = findEnv((e) => !e.parentToolCallId && e.type === "message_start" && e.role === "assistant"
      && env.indexOf(e) > env.indexOf(steerMainEnv), "parent steer-reply generation");
    assert.equal(steerReplyStart.contextInputId, `message:${steerMainEnv.messageId}`, "parent steer reply anchored to the steer, not A");
    const child0 = findEnv((e) => e.parentToolCallId === TASK_CALL_ID && e.type === "message_start" && e.role === "assistant", "child reply0 generation");
    assert.equal(child0.contextInputId, `tool:${TASK_CALL_ID}`, "child first generation anchored to the Task row");
    const childBatched = findEnv((e) => e.parentToolCallId === TASK_CALL_ID && e.type === "message_start" && e.role === "assistant"
      && env.indexOf(e) > env.indexOf(steerAEnv) && env.indexOf(e) > env.indexOf(steerBEnv), "child batched-reply generation");
    assert.equal(childBatched.contextInputId, `message:${steerBEnv.messageId}`, "child batched reply anchored to the latest consumed steer (B), not steer A");
    phases.envelopeIdentities = {
      userA: userAEnv.messageId, steerMain: steerMainEnv.messageId,
      steerA: steerAEnv.messageId, steerB: steerBEnv.messageId,
      taskEndAnchor: taskEnd.contextInputId, steerReplyAnchor: steerReplyStart.contextInputId,
      child0Anchor: child0.contextInputId, childBatchedAnchor: childBatched.contextInputId,
    };

    // -- Durable + served positions (real host reads behind the DOM).
    const delegationId = fixture.delegationId;
    assert(delegationId, "fixture learned delegationId from the Task receipt");
    const checkDurable = async (label) => {
      const main = await driver.sessionDetail(sessionId);
      const win = await driver.windowedMainSessionDetail(sessionId);
      const delegation = await driver.invoke("window.piDesktop.channels.invoke.sessionGet", {
        id: sessionId, messageLimit: 100, contentLimit: 64 * 1024,
        historyScope: { kind: "delegation", id: delegationId },
      });
      const rows = main.messages;
      const userA = byText(rows, PROMPT_A); const steer = byText(rows, STEER_MAIN);
      const task = rows.find((r) => r.toolCallId === TASK_CALL_ID);
      const replySteer = byText(rows, PARENT_STEER_REPLY);
      assert(userA && steer && task && replySteer, `${label}: main rows persisted`);
      assert.equal(userA.contextAnchor ?? undefined, undefined, `${label}: user row itself has no contextAnchor`);
      assert.equal(steer.contextAnchor ?? undefined, undefined, `${label}: steer user row has no contextAnchor`);
      assertPosLess(task, steer, `${label}: Task position before steer`);
      assertPosLess(steer, replySteer, `${label}: steer position before its reply`);
      if (task.contextAnchor) assert.equal(task.contextAnchor, userA.announceOrder, `${label}: Task anchored to user A stamp`);
      assert.equal(replySteer.contextAnchor, steer.announceOrder, `${label}: steer reply anchored to steer stamp`);
      assert.deepEqual(posOf(replySteer), [steer.announceOrder, replySteer.announceOrder], `${label}: reply canonicalPosition is (steerStamp, ownStamp)`);
      assert.equal(posOf(userA)[1], 0, `${label}: user row local position is 0`);
      // Windowed main read serves the same positions for the same ids.
      const winById = new Map(win.messages.map((r) => [r.id, r]));
      assert.deepEqual(posOf(winById.get(replySteer.id)), posOf(replySteer), `${label}: windowed read serves identical reply position`);
      // Child rows through the real delegation-scoped read.
      const childRows = delegation.session.messages;
      const cReply0 = byText(childRows, CHILD_REPLY_0);
      const cSteerA = byText(childRows, STEER_A);
      const cSteerB = byText(childRows, STEER_B); const cReplyFinal = byText(childRows, CHILD_REPLY_FINAL);
      assert(cReply0 && cSteerA && cSteerB && cReplyFinal, `${label}: child rows persisted (${childRows.map((r) => r.id).join(",")})`);
      assert.notEqual(cSteerA.id, cSteerB.id, `${label}: batched steer echoes keep distinct row identities`);
      assert.equal(cReply0.contextAnchor, task.announceOrder, `${label}: reply0 anchored to Task stamp`);
      // One batched generation consumed both steers: it anchors to the
      // latest consumed steer (B), so it sorts behind both echoes.
      assert.equal(cReplyFinal.contextAnchor, cSteerB.announceOrder, `${label}: batched reply anchored to latest steer B stamp`);
      assert.equal(cSteerA.contextAnchor ?? undefined, undefined, `${label}: steer A echo unanchored`);
      assertPosLess(cSteerA, cReplyFinal, `${label}: batched reply sorts behind steer A echo`);
      assertPosLess(cSteerB, cReplyFinal, `${label}: steer B before batched reply`);
      return {
        main: rows.map((r) => [r.id, r.canonicalPosition ?? null]),
        child: childRows.map((r) => [r.id, r.canonicalPosition ?? null]),
      };
    };
    const beforeRestart = await checkDurable("before restart");
    phases.durableBeforeRestart = beforeRestart;
    const mainOrderBefore = await driver.evaluate(mainOrderExpr());
    const childOrderBefore = (await driver.evaluate(subagentOrderExpr())).tokens;

    // -- Full quit + relaunch on same data dir/profile: no reinsertion.
    await stopDriver();
    await launch();
    await driver.selectSession(sessionId);
    await waitFor(async () => {
      const order = await driver.evaluate(mainOrderExpr());
      return order && idx(order, "userA") >= 0 && idx(order, "steerMain") > idx(order, "task");
    }, 90_000, "main order after relaunch");
    const mainOrderAfter = await driver.evaluate(mainOrderExpr());
    phases.mainAfterRelaunch = mainOrderAfter;
    assertSubsequence(mainOrderAfter, ["userA", "task", "steerMain"], "main after relaunch");
    assert.deepEqual(
      mainOrderAfter.filter((t) => mainOrderBefore.includes(t)),
      mainOrderBefore.filter((t) => mainOrderAfter.includes(t)),
      "main token order identical before/after restart (no reinsertion)",
    );
    await driver.evaluate(
      `document.querySelector('[data-scroll-owner="transcript"] button.subagent-task-card')?.click()`);
    await waitFor(async () => {
      const s = await driver.evaluate(subagentOrderExpr());
      return s && idx(s.tokens, "replyFinal") >= 0;
    }, 90_000, "child order after relaunch");
    const childAfter = (await driver.evaluate(subagentOrderExpr())).tokens;
    phases.childAfterRelaunch = childAfter;
    assertSubsequence(childAfter, ["prompt", "reply0", "steerA", "steerB", "replyFinal"], "child after relaunch");
    assert.deepEqual(childAfter, childOrderBefore, "child token order identical before/after restart");
    const afterRestart = await checkDurable("after restart");
    assert.deepEqual(afterRestart, beforeRestart, "served canonical positions unchanged across restart");

    assert.deepEqual(driver.exceptions, [], "renderer raised no exception");
    assert.deepEqual(fixture.failures, [], "model fixture saw no malformed request");
    phases.modelRequests = { parent: parentRequests(fixture).length, child: childRequests(fixture).length };
    phases.evidenceLevel = "live Electron window (composer + held SSE gates + DOM order + host reads + restart)";
    phases.notProven = [
      "legacy mixed-line rebuild mark placement (covered by e2e-legacy-rebuild-mark-real-host.mjs)",
      "native window visibility/focus (driver asserts hidden-launch policy only)",
      "screenshot/paint timing (CDP driver exposes evaluate only)",
    ];
  } finally {
    await stopDriver();
    await fixture.close();
  }
  const result = {
    ...captureProvenance({ scenario: SCENARIO, root: repositoryRoot(), tree, paths }),
    status: "PASS", evidenceLevel: "live",
    phases,
  };
  console.log(`RESULT ${JSON.stringify(result)}`);
  removeTaskflowWorkspace(paths);
}

if (process.argv.includes("--check")) {
  runCheck();
} else {
  main().catch(async (error) => {
    console.error(`RESULT ${JSON.stringify({
      scenario: SCENARIO, status: "FAIL",
      reason: (error?.stack ?? String(error)).split("\n").slice(0, 20).join(" | "),
    })}`);
    process.exitCode = 1;
  });
}
