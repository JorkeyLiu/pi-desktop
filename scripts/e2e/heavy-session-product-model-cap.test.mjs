#!/usr/bin/env node
// Boundary tests for the heavy-session product model root plan, driven only
// through the public decide() seam with captured runtime message shapes:
// the real Task started receipt ("Delegation <id> started: ..."), the real
// working-cap refusal text, TaskWait report blocks, and idle-wakeup user
// messages carrying the same blocks. No Electron, no HTTP.
// Run: node --test scripts/e2e/heavy-session-product-model-cap.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { WORKER_AGENT } from "./heavy-session-product-config.mjs";
import { resolveProductConfig } from "./heavy-session-product-config.mjs";
import {
  ROOT_PERSONA,
  briefFor,
  checkHeavyProductScript,
  createHeavyProductScript,
  doneMarker,
} from "./heavy-session-product-model.mjs";

const config12 = () => resolveProductConfig(["--mode", "smoke", "--workers", "12"]);
const decide12 = () => createHeavyProductScript(config12()).decide;

// Real runtime shapes (packages/agent-runtime runtime.ts started receipt and
// agent-organization.ts workingCapErrorText; subagent-progress.ts blocks).
const startedText = (i) =>
  `Delegation del-hv-${i} started: the Heavy Worker subagent is working in the background (Heavy worker ${i}). Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.`;
const CAP_TEXT =
  "10 delegations are already doing work in this session. Wait for some with TaskWait or stop them with TaskStop before delegating more.";
const reportBlock = (i) =>
  `## Heavy Worker (del-hv-${i}) — completed\n${doneMarker(i)} HV-FIXTURE-NOTE-91c4 rounds=2`;
const reportText = (indices) => indices.map(reportBlock).join("\n\n");

function rootRecord(messages) {
  return { model: "taskflow-fixture", messages, tools: [] };
}
function taskCall(i, id = `hv-task-${i}`) {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{
      id,
      function: {
        name: "Task",
        arguments: JSON.stringify({
          agent: WORKER_AGENT.id,
          description: `Heavy worker ${i}`,
          task: briefFor(i),
        }),
      },
    }],
  };
}
function toolResult(id, content, extra = {}) {
  return { role: "tool", tool_call_id: id, content, ...extra };
}
function waitCall(id) {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{ id, function: { name: "TaskWait", arguments: "{}" } }],
  };
}
function seedMessages() {
  return [
    { role: "system", content: `persona ${ROOT_PERSONA}` },
    { role: "user", content: "HV-PRODUCT-TRIGGER dispatch 12 heavy workers" },
  ];
}
function usedCallIds(messages) {
  const ids = new Set();
  for (const m of messages) {
    for (const c of m.tool_calls ?? []) if (c?.id) ids.add(c.id);
    const rid = m.tool_call_id ?? m.toolCallId;
    if (rid) ids.add(rid);
  }
  return ids;
}
function appendAction(messages, action) {
  messages.push({
    role: "assistant",
    content: (action.textChunks ?? []).join(""),
    tool_calls: (action.calls ?? []).map((c) => ({
      id: c.id,
      function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
    })),
  });
}
const range = (n) => Array.from({ length: n }, (_, i) => i + 1);

test("captured failure replay: cap-refused 11/12 are redispatched after the first 10 report", () => {
  const decide = decide12();
  const messages = seedMessages();
  for (const i of range(12)) {
    messages.push(taskCall(i));
    messages.push(toolResult(`hv-task-${i}`, i <= 10 ? startedText(i) : CAP_TEXT));
  }
  messages.push(waitCall("hv-wait-12"));
  messages.push(toolResult("hv-wait-12", reportText(range(10))));

  const action = decide(rootRecord(messages));
  assert.equal(action.calls?.length, 1);
  assert.equal(action.calls[0].name, "Task", "cap-refused workers must be dispatched, not waited on forever");
  assert.equal(action.calls[0].args.description, "Heavy worker 11");
  assert.ok(!usedCallIds(messages).has(action.calls[0].id), "retry uses a fresh tool_call_id");
});

test("working cap: with 10 in flight and no reports the plan waits (fresh wait ids, never over-dispatch)", () => {
  const decide = decide12();
  const messages = seedMessages();
  for (const i of range(10)) {
    messages.push(taskCall(i));
    messages.push(toolResult(`hv-task-${i}`, startedText(i)));
  }
  // The runtime has taught the plan its capacity: worker 11 was refused at
  // the cap ("10 delegations are already doing work..."), so with 10 still
  // in flight the plan waits instead of retrying into the same refusal.
  messages.push(taskCall(11), toolResult("hv-task-11", CAP_TEXT));
  const first = decide(rootRecord(messages));
  assert.equal(first.calls?.[0]?.name, "TaskWait", "no 11th dispatch while 10 are in flight");
  appendAction(messages, first);
  // A timed-out wait returns a heartbeat note, still no reports.
  messages.push(toolResult(
    first.calls[0].id,
    "Still running after 30s: 0/10 finished. This is not a failure — unfinished delegates keep working and the runtime will deliver their reports when they finish. Call TaskStop only to cancel.",
  ));
  const second = decide(rootRecord(messages));
  assert.equal(second.calls?.[0]?.name, "TaskWait");
  assert.notEqual(second.calls[0].id, first.calls[0].id, "repeated waits never reuse a tool_call_id");
  assert.ok(!usedCallIds(messages).has(second.calls[0].id));
});

test("partial TaskWait reports free cap slots: dispatch resumes for the missing workers only", () => {
  const decide = decide12();
  const messages = seedMessages();
  for (const i of range(10)) {
    messages.push(taskCall(i));
    messages.push(toolResult(`hv-task-${i}`, startedText(i)));
  }
  messages.push(waitCall("hv-wait-10"));
  messages.push(toolResult("hv-wait-10", reportText([1, 2, 3])));

  const a11 = decide(rootRecord(messages));
  assert.equal(a11.calls?.[0]?.name, "Task");
  assert.equal(a11.calls[0].args.description, "Heavy worker 11");
  appendAction(messages, a11);
  messages.push(toolResult(a11.calls[0].id, startedText(11)));

  const a12 = decide(rootRecord(messages));
  assert.equal(a12.calls?.[0]?.name, "Task");
  assert.equal(a12.calls[0].args.description, "Heavy worker 12");
  appendAction(messages, a12);
  messages.push(toolResult(a12.calls[0].id, startedText(12)));

  const wait = decide(rootRecord(messages));
  assert.equal(wait.calls?.[0]?.name, "TaskWait", "all 12 accepted: converge on the remainder");
});

test("duplicate idle wakeups deliver reports once: no duplicate starts, no double count, plan converges to all 12 DONE", () => {
  const decide = decide12();
  const messages = seedMessages();
  for (const i of range(10)) {
    messages.push(taskCall(i));
    messages.push(toolResult(`hv-task-${i}`, startedText(i)));
  }
  // Workers finish while root is idle; runtime wakes it with a user message
  // carrying the assembled report blocks — twice (repeated wake boundary).
  messages.push({ role: "user", content: reportText(range(10)) });
  messages.push({ role: "user", content: reportText(range(10)) });

  const a11 = decide(rootRecord(messages));
  assert.equal(a11.calls?.[0]?.name, "Task");
  assert.equal(a11.calls[0].args.description, "Heavy worker 11");
  appendAction(messages, a11);
  messages.push(toolResult(a11.calls[0].id, startedText(11)));

  // The same wakeup replayed after 11 started must not re-dispatch 1-10 or 11.
  messages.push({ role: "user", content: reportText(range(10)) });
  const a12 = decide(rootRecord(messages));
  assert.equal(a12.calls?.[0]?.name, "Task");
  assert.equal(a12.calls[0].args.description, "Heavy worker 12");
  appendAction(messages, a12);
  messages.push(toolResult(a12.calls[0].id, startedText(12)));

  messages.push(waitCall("hv-wait-final"));
  messages.push(toolResult("hv-wait-final", reportText([11, 12])));

  const final = decide(rootRecord(messages));
  assert.equal(final.calls, undefined, "all 12 reported: root synthesizes instead of dispatching/waiting");
  const text = (final.textChunks ?? []).join("");
  assert.ok(text.startsWith("HV-ROOT-FINAL"), `final text: ${text}`);
  for (const i of range(12)) assert.ok(text.includes(doneMarker(i)), `final lists ${doneMarker(i)}`);
});

test("non-capacity Task errors fail fast in both wire and internal result shapes", () => {
  const decide = decide12();
  // Wire shape: isError/details are dropped by the OpenAI converter; only
  // the result text survives.
  const wire = seedMessages();
  wire.push(taskCall(1), toolResult("hv-task-1", startedText(1)));
  wire.push(taskCall(2), toolResult("hv-task-2", "unknown agent definition: hv-worker"));
  assert.throws(() => decide(rootRecord(wire)), /worker 2.*non-capacity|non-capacity.*worker 2/i);

  // Internal shape: toolResult message carrying isError.
  const internal = seedMessages();
  internal.push(taskCall(1), toolResult("hv-task-1", startedText(1)));
  internal.push(taskCall(2), {
    role: "toolResult",
    toolCallId: "hv-task-2",
    toolName: "Task",
    content: [{ type: "text", text: "permission denied for hv-worker" }],
    isError: true,
  });
  assert.throws(() => decide(rootRecord(internal)), /worker 2.*non-capacity|non-capacity.*worker 2/i);
});

test("cap refusal is retried only after convergence frees a slot, with a fresh id", () => {
  const decide = decide12();
  const messages = seedMessages();
  for (const i of range(10)) {
    messages.push(taskCall(i));
    messages.push(toolResult(`hv-task-${i}`, startedText(i)));
  }
  // Even if a cap refusal for 11 is already in history, while 10 are still
  // in flight the plan must wait, not retry blindly.
  messages.push(taskCall(11), toolResult("hv-task-11", CAP_TEXT));
  const waiting = decide(rootRecord(messages));
  assert.equal(waiting.calls?.[0]?.name, "TaskWait");
  appendAction(messages, waiting);
  messages.push(toolResult(waiting.calls[0].id, reportText([1, 2, 3, 4, 5])));

  const retry = decide(rootRecord(messages));
  assert.equal(retry.calls?.[0]?.name, "Task");
  assert.equal(retry.calls[0].args.description, "Heavy worker 11");
  assert.ok(!usedCallIds(messages).has(retry.calls[0].id), "cap retry never reuses the refused call id");
});

test("no capacity observed yet: the plan advances on starts and waits only once a refusal teaches the cap", () => {
  const decide = decide12();
  const messages = seedMessages();
  for (const i of [1, 2, 3]) {
    messages.push(taskCall(i), toolResult(`hv-task-${i}`, startedText(i)));
  }
  const action = decide(rootRecord(messages));
  assert.equal(action.calls?.[0]?.name, "Task", "unknown capacity does not stall dispatch");
  assert.equal(action.calls[0].args.description, "Heavy worker 4");
});

test("capacity is derived from the runtime refusal text, not a local constant (2-slot environment)", () => {
  const decide = decide12();
  const cap2 =
    "2 delegations are already doing work in this session. Wait for some with TaskWait or stop them with TaskStop before delegating more.";
  const messages = seedMessages();
  messages.push(taskCall(1), toolResult("hv-task-1", startedText(1)));
  messages.push(taskCall(2), toolResult("hv-task-2", startedText(2)));
  messages.push(taskCall(3), toolResult("hv-task-3", cap2));

  const waiting = decide(rootRecord(messages));
  assert.equal(
    waiting.calls?.[0]?.name,
    "TaskWait",
    "2 in flight at the derived cap: wait (a hardcoded larger cap would dispatch into another refusal)",
  );
  appendAction(messages, waiting);
  messages.push(toolResult(waiting.calls[0].id, reportText([1])));

  const retry = decide(rootRecord(messages));
  assert.equal(retry.calls?.[0]?.name, "Task");
  assert.equal(retry.calls[0].args.description, "Heavy worker 3");
  assert.ok(!usedCallIds(messages).has(retry.calls[0].id), "retry after convergence uses a fresh id");
});

test("simulation boundary maxActive=2: 12 workers converge in waves with at most one refusal per wave", () => {
  const summary = checkHeavyProductScript(config12(), { maxActive: 2 });
  assert.equal(summary.maxActive, 2);
  assert.equal(summary.startedWorkers, 12, "every worker accepted exactly once");
  assert.equal(summary.taskWaitCalls, 6, "two per wave, six waves");
  assert.ok(
    summary.taskAttempts <= 12 + summary.taskWaitCalls,
    `attempts=${summary.taskAttempts}: the plan learns the cap from the first refusal of each wave, never spinning on it`,
  );
  for (const i of range(12)) assert.ok(summary.finalText.includes(doneMarker(i)));
});

test("simulation: 12 workers converge under the cap with real receipts; smoke shape unchanged", () => {
  const summary12 = checkHeavyProductScript(config12());
  assert.equal(summary12.startedWorkers, 12, "every worker accepted exactly once");
  assert.ok(
    summary12.taskAttempts <= 12 + summary12.taskWaitCalls,
    `attempts=${summary12.taskAttempts}: at most one capacity refusal per wave while learning the boundary cap`,
  );
  assert.ok(summary12.taskWaitCalls >= 2, "12 workers settle in cap-sized waves");
  assert.equal(summary12.readCalls, 12 * config12().rounds);
  for (const i of range(12)) assert.ok(summary12.finalText.includes(doneMarker(i)));

  const smoke = resolveProductConfig(["--mode", "smoke", "--workers", "3", "--rounds", "2", "--chunks-per-round", "2"]);
  const summary3 = checkHeavyProductScript(smoke);
  assert.equal(summary3.taskCalls, 3);
  assert.equal(summary3.taskWaitCalls, 1);
  assert.equal(summary3.readCalls, 6);
});
