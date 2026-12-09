import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/*
 * User-direct child control is narrowed to one emergency exception: the
 * running child's own card, transcript-tab footer, and dock row may each
 * stop that one child (`agentStopSubagents`, exactly one delegation id).
 * Everything else the
 * removed channel offered stays gone: a user may not steer text into a
 * running child or continue a settled one, and there is no stop-all form.
 * Those actions belong to the parent model's own tools.
 *
 * Removed and absent: the `agentSteerSubagent` / `agentContinueSubagent`
 * IPC entries, their main-process handlers, the renderer `api` methods,
 * sidecar routes, and the host-runtime port methods; any stop-all form of
 * `agentStopSubagents` (omitted or multi-id list).
 *
 * Restored (emergency stop only): the `agentStopSubagents` IPC entry, its
 * main-process handler, the renderer `api.stopSubagents` method, the
 * sidecar `agent.stopSubagents` route, the local-only remote-safety entry,
 * and the `SubagentStopButton` at its three historical placements (card,
 * tab footer, dock row).
 *
 * Preserved: `Task`, `TaskWait`, `TaskList`, `TaskSteer`, `TaskStop`, the
 * runtime `stopSubagents` kernel behind `TaskStop`, `Task(resume)`
 * semantics, the read-only transcript tab (footer stop only, no composer),
 * and parent-abort cascading to children.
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

test("the IPC protocol exposes the emergency stop and no send/resume channel", () => {
  // Parent-level agent control stays: a user still stops the whole turn, and
  // that abort cascades to the children.
  assert.match(protocol, /agentAbort: "pi-desktop\/agent\/abort",/);
  assert.match(protocol, /agentStop: "pi-desktop\/agent\/stop",/);
  // The one restored per-child channel: stop exactly one delegation.
  assert.match(protocol, /agentStopSubagents: "pi-desktop\/agent\/stop-subagents",/);
  assert.match(sharedAgentTypes, /AgentStopSubagentsRequest/);
  assert.match(sharedAgentTypes, /AgentStopSubagentsResponse/);
  // The send/resume channels stay gone from the constants, the channel
  // strings, and the shared types.
  for (const key of ["agentSteerSubagent", "agentContinueSubagent"]) {
    assert.doesNotMatch(protocol, new RegExp(`${key}:`), `${key} still maps a channel`);
  }
  for (const channel of [
    "pi-desktop/agent/steerSubagent",
    "pi-desktop/agent/continueSubagent",
  ]) {
    assert.ok(!protocol.includes(channel), `${channel} still reserves a channel`);
  }
  assert.doesNotMatch(
    sharedAgentTypes,
    /AgentSteerSubagent|AgentContinueSubagent/,
  );
});

test("main, renderer API, and remote safety carry stop only — never send/resume", () => {
  assert.match(agentIpc, /IPC\.invoke\.agentStopSubagents/);
  assert.doesNotMatch(agentIpc, /agentSteerSubagent|agentContinueSubagent/);
  // The attachment plumbing existed only for user child input.
  assert.doesNotMatch(promptAttachments, /prepareSubagentPromptAttachments|PreparedSubagentAttachment/);
  assert.doesNotMatch(promptAttachments, /MAX_SUBAGENT_INLINE_ATTACHMENTS/);
  assert.match(api, /stopSubagents: \(req: AgentStopSubagentsRequest\)/);
  assert.doesNotMatch(api, /steerSubagent|continueSubagent/);
  // The emergency stop is local-only, like the parent-level steer/queue
  // channels: a remote session refuses it.
  assert.match(remoteSafety, /const localOnly = new Set<string>\(\[/);
  assert.match(remoteSafety, /IPC\.invoke\.agentStopSubagents/);
  assert.doesNotMatch(remoteSafety, /agentSteerSubagent|agentContinueSubagent/);
});

test("the sidecar routes the emergency stop and nothing else per-child", () => {
  assert.match(sidecar, /case "agent\.stopSubagents":/);
  assert.doesNotMatch(sidecar, /agent\.(steerSubagent|continueSubagent)/);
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
  // The model/reasoning binding is a compact footer only: no disabled field
  // and no textarea. The one control that reaches the child is the compact
  // emergency stop at the footer's right end (the former composer stop
  // slot), keyed by the chain-latest identity — no composer, input, send,
  // or resume is restored around it.
  assert.doesNotMatch(subagentTranscriptTab, /<Textarea|<textarea/);
  assert.doesNotMatch(subagentTranscriptTab, /readonlyReason|panel\.subagentReadOnly/);
  assert.match(subagentTranscriptTab, /<footer className="subagent-transcript-footer" data-testid="subagent-panel-footer">/);
  assert.match(subagentTranscriptTab, /subagent-transcript-model-static/);
  assert.doesNotMatch(subagentTranscriptTab, /api\.(steerSubagent|continueSubagent|stopSubagents)\(/);
  assert.match(
    subagentTranscriptTab,
    /<SubagentStopButton delegationId=\{activeDelegationId\} running compact \/>/,
  );
  assert.doesNotMatch(
    subagentTranscriptTab,
    /ComposerShell|ComposerInput|ComposerSendButton|<Textarea|<textarea/,
  );
});
