import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/*
 * User-direct subagent instance control is gone: a user may not steer text into
 * a running child, continue a settled child, or stop one child. Those actions
 * belong to the parent model's own tools, so this contract covers the removed
 * public surface and the runtime kernels those tools still call.
 *
 * Removed: the `agentStopSubagents` / `agentSteerSubagent` /
 * `agentContinueSubagent` IPC entries, their main-process handlers, the renderer
 * `api` methods, sidecar routes, and the host-runtime port methods.
 *
 * Preserved: `Task`, `TaskWait`, `TaskList`, `TaskSteer`, `TaskStop`, the
 * runtime `stopSubagents` kernel behind `TaskStop`, `Task(resume)` semantics,
 * the read-only transcript tab, and parent-abort cascading to children.
 */

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

const [
  protocol,
  sharedAgentTypes,
  agentIpc,
  promptAttachments,
  api,
  remoteSafety,
  sidecar,
  agentHostPorts,
  hostRuntime,
  runtime,
  subagentControl,
  subagentTools,
  subagentTranscriptTab,
  subagentResume,
] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../../../packages/shared/src/types/agent.ts"),
  read("../electron/main/ipc/agent-ipc.ts"),
  read("../electron/main/prompt-attachments.ts"),
  read("../src/lib/api.ts"),
  read("../src/lib/remote-ipc-safety.ts"),
  read("../../../packages/agent-runtime/src/sidecar.ts"),
  read("../../../packages/agent-host/src/ports.ts"),
  read("../../../packages/host-runtime/src/runtime-service.ts"),
  read("../../../packages/agent-runtime/src/runtime.ts"),
  read("../../../packages/agent-runtime/src/subagent-control.ts"),
  read("../../../packages/agent-runtime/src/subagent.ts"),
  read("../src/components/workpanel/SubagentTranscriptTab.tsx"),
  read("../../../packages/agent-runtime/src/subagent-resume.ts"),
]);

test("the IPC protocol exposes no user-direct child control", () => {
  // Parent-level agent control stays: a user still stops the whole turn, and
  // that abort cascades to the children.
  assert.match(protocol, /agentAbort: "pi-desktop\/agent\/abort",/);
  assert.match(protocol, /agentStop: "pi-desktop\/agent\/stop",/);
  // The three per-child channels are gone from the constants and from every
  // channel string they used to reserve.
  for (const key of [
    "agentStopSubagents",
    "agentSteerSubagent",
    "agentContinueSubagent",
  ]) {
    assert.doesNotMatch(protocol, new RegExp(`${key}:`), `${key} still maps a channel`);
  }
  for (const channel of [
    "pi-desktop/agent/stop-subagents",
    "pi-desktop/agent/steerSubagent",
    "pi-desktop/agent/continueSubagent",
  ]) {
    assert.ok(!protocol.includes(channel), `${channel} still reserves a channel`);
  }
  // Their request/response types went with them.
  assert.doesNotMatch(
    sharedAgentTypes,
    /AgentStopSubagents|AgentSteerSubagent|AgentContinueSubagent/,
  );
});

test("no main-process handler, renderer API, or remote-safety entry reaches a child", () => {
  assert.doesNotMatch(agentIpc, /agentStopSubagents|agentSteerSubagent|agentContinueSubagent/);
  // The attachment plumbing existed only for user child input.
  assert.doesNotMatch(promptAttachments, /prepareSubagentPromptAttachments|PreparedSubagentAttachment/);
  assert.doesNotMatch(promptAttachments, /MAX_SUBAGENT_INLINE_ATTACHMENTS/);
  assert.doesNotMatch(api, /steerSubagent|continueSubagent|stopSubagents/);
  // A remote session used to reject the local-only child controls; the local
  // allow-list keeps the parent-level channels and nothing per-child.
  assert.match(remoteSafety, /const localOnly = new Set<string>\(\[/);
  assert.doesNotMatch(remoteSafety, /agentStopSubagents|agentSteerSubagent|agentContinueSubagent/);
});

test("the sidecar and host runtime keep only parent-level agent routes", () => {
  assert.doesNotMatch(sidecar, /agent\.(stopSubagents|steerSubagent|continueSubagent)/);
  assert.match(sidecar, /case "agent\.abort"/);
  assert.doesNotMatch(
    agentHostPorts,
    /steerSubagent|continueSubagent/,
  );
  assert.doesNotMatch(hostRuntime, /steerSubagent\(|continueSubagent\(/);
  // The host still owns the parent turn lifecycle the cascade rides.
  assert.match(hostRuntime, /async steerTurn\(|async abort\(/);
});

test("the runtime kernels behind the parent model's Task tools survive", () => {
  // `TaskStop` calls this directly; it mutates the child records themselves.
  assert.match(runtime, /async stopSubagents\(ids: string\[\] = \[\]\)/);
  assert.match(runtime, /private buildSubagentStopTool\(\): AgentTool/);
  assert.match(subagentControl, /export async function stopSubagentRecords\(/);
  // `TaskSteer` is the only steer channel and stays model-owned.
  assert.match(runtime, /private buildSubagentSteerTool\(\): AgentTool/);
  assert.match(subagentTools, /export const SUBAGENT_STEER_TOOL_NAME = "TaskSteer";/);
  // `Task(resume)` semantics are untouched: a settled chain still resumes and
  // a running one is still rejected with the steer hint.
  assert.match(subagentResume, /is still running/);
  assert.match(subagentResume, /TaskSteer/);
});

test("the transcript tab has no direct input surface", () => {
  // The model/reasoning binding is a compact footer only: no disabled field,
  // no textarea, and no control that reaches the child.
  assert.doesNotMatch(subagentTranscriptTab, /<Textarea|<textarea/);
  assert.doesNotMatch(subagentTranscriptTab, /readonlyReason|panel\.subagentReadOnly/);
  assert.match(subagentTranscriptTab, /<footer className="subagent-transcript-footer" data-testid="subagent-panel-footer">/);
  assert.match(subagentTranscriptTab, /subagent-transcript-model-static/);
  assert.doesNotMatch(subagentTranscriptTab, /api\.(steerSubagent|continueSubagent|stopSubagents)\(/);
  assert.doesNotMatch(subagentTranscriptTab, /SubagentStopButton/);
});
