import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/*
 * User-direct child control surface (multi-level delegation):
 * - emergency stop of exactly one running child (`agentStopSubagents`, one id);
 * - text-only direct input in the child's tab: steer a running child,
 *   continue a settled one (`agentSteerSubagent` / `agentContinueSubagent`),
 *   local sessions only;
 * - still absent: attachment plumbing for child input and any stop-all form.
 *
 * Renderer-owned parts are asserted here (api methods, remote-safety
 * local-only entries, tab input mount). The protocol/shared/sidecar/main
 * entries are owned by the backend lane and asserted as the final contract.
 *
 * Preserved: `Task`, `TaskWait`, `TaskList`, `TaskSteer`, `TaskStop`, the
 * runtime `stopSubagents` kernel behind `TaskStop`, `Task(resume)`
 * semantics, and parent-abort cascading to children.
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
  subagentDirectInput,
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
  read("../src/components/workpanel/SubagentDirectInput.tsx"),
  read("../../../packages/agent-runtime/src/subagent-resume.ts"),
]);

test("the IPC protocol exposes the emergency stop plus steer/continue channels", () => {
  assert.match(protocol, /agentAbort: "pi-desktop\/agent\/abort",/);
  assert.match(protocol, /agentStop: "pi-desktop\/agent\/stop",/);
  assert.match(protocol, /agentStopSubagents: "pi-desktop\/agent\/stop-subagents",/);
  assert.match(sharedAgentTypes, /AgentStopSubagentsRequest/);
  assert.match(sharedAgentTypes, /AgentStopSubagentsResponse/);
  // Direct text input channels (backend lane): steer running, continue settled.
  assert.match(protocol, /agentSteerSubagent:/);
  assert.match(protocol, /agentContinueSubagent:/);
  assert.match(sharedAgentTypes, /AgentSteerSubagentRequest/);
  assert.match(sharedAgentTypes, /AgentContinueSubagentRequest/);
});

test("main, renderer API, and remote safety carry stop plus local-only direct input", () => {
  assert.match(agentIpc, /IPC\.invoke\.agentStopSubagents/);
  assert.match(api, /stopSubagents: \(req: AgentStopSubagentsRequest\)/);
  assert.doesNotMatch(api, /stopAll/i);
  // Renderer direct-input methods on the shared IPC channels.
  assert.match(api, /steerSubagent: \(req: AgentSteerSubagentRequest\)/);
  assert.match(api, /continueSubagent: \(req: AgentContinueSubagentRequest\)/);
  assert.match(api, /IPC\.invoke\.agentSteerSubagent/);
  assert.match(api, /IPC\.invoke\.agentContinueSubagent/);
  // The attachment plumbing existed only for user child input and stays gone:
  // direct input is text-only.
  assert.doesNotMatch(promptAttachments, /prepareSubagentPromptAttachments|PreparedSubagentAttachment/);
  assert.doesNotMatch(promptAttachments, /MAX_SUBAGENT_INLINE_ATTACHMENTS/);
  // Emergency stop and direct input are local-only for remote sessions.
  assert.match(remoteSafety, /const localOnly = new Set<string>\(\[/);
  assert.match(remoteSafety, /IPC\.invoke\.agentStopSubagents/);
  assert.match(remoteSafety, /IPC\.invoke\.agentSteerSubagent/);
  assert.match(remoteSafety, /IPC\.invoke\.agentContinueSubagent/);
});

test("electron IPC and the sidecar route stop plus steer/continue to the runtime kernels", () => {
  assert.match(sidecar, /case "agent\.stopSubagents":/);
  assert.match(sidecar, /case "agent\.steerSubagent":/);
  assert.match(sidecar, /case "agent\.continueSubagent":/);
  assert.match(sidecar, /runtime\.steerSubagent\(/);
  assert.match(sidecar, /runtime\.continueSubagent\(/);
  assert.match(agentIpc, /sidecar\.call<AgentSteerSubagentResponse>\("agent\.steerSubagent"/);
  assert.match(agentIpc, /sidecar\.call<AgentContinueSubagentResponse>\("agent\.continueSubagent"/);
  assert.match(runtime, /async steerSubagent\(/);
  assert.match(runtime, /async continueSubagent\(/);
});

test("the runtime kernels behind the parent model's Task tools survive", () => {
  assert.match(runtime, /async stopSubagents\(ids: string\[\] = \[\]/);
  assert.match(runtime, /private buildSubagentStopTool\(\): AgentTool/);
  assert.match(subagentControl, /export async function stopSubagentRecords\(/);
  assert.match(runtime, /private buildSubagentSteerTool\(\): AgentTool/);
  assert.match(subagentTools, /export const SUBAGENT_STEER_TOOL_NAME = "TaskSteer";/);
  assert.match(subagentResume, /is still running/);
  assert.match(subagentResume, /TaskSteer/);
});

test("the transcript tab mounts the text-only direct input, not a composer", () => {
  assert.match(subagentTranscriptTab, /<footer className="subagent-transcript-footer" data-testid="subagent-panel-footer">/);
  assert.match(subagentTranscriptTab, /subagent-transcript-model-static/);
  assert.match(subagentTranscriptTab, /<SubagentDirectInput sessionId=\{activeSessionId \?\? null\} delegationId=\{activeDelegationId\} running=\{running\} \/>/);
  assert.match(
    subagentTranscriptTab,
    /<SubagentStopButton delegationId=\{activeDelegationId\} running compact \/>/,
  );
  assert.doesNotMatch(subagentTranscriptTab, /ComposerShell|ComposerInput|ComposerSendButton/);
  // The input component itself: shared primitives, text-only, fail-closed gates.
  assert.match(subagentDirectInput, /api\.steerSubagent\(req\)/);
  assert.match(subagentDirectInput, /api\.continueSubagent\(req\)/);
  assert.match(subagentDirectInput, /canUseLocalTools/);
  assert.match(subagentDirectInput, /canSteer/);
  assert.match(subagentDirectInput, /canPrompt/);
  assert.match(subagentDirectInput, /crypto\.randomUUID\(\)/);
  assert.doesNotMatch(subagentDirectInput, /attachment/i);
});
