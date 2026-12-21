import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/*
 * User-direct child control surface (multi-level delegation):
 * - emergency stop of exactly one running child (`agentStopSubagents`, one id);
 * - direct input in the child's tab on the shared composer surface: steer a
 *   running child, continue a settled one (`agentSteerSubagent` /
 *   `agentContinueSubagent`), local sessions only, with image attachments
 *   staged and prepared at the host prompt-attachment boundary;
 * - still absent: any stop-all form.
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
  subagentComposerController,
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
  read("../src/features/chat/composer/hooks/useSubagentComposerController.ts"),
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
  // Attachment plumbing is restored at the same host security boundary as
  // main-composer prompts: session-root-contained image preparation.
  assert.match(promptAttachments, /prepareSubagentPromptAttachments/);
  assert.match(promptAttachments, /PreparedSubagentAttachment/);
  assert.match(promptAttachments, /MAX_SUBAGENT_INLINE_ATTACHMENTS = 8/);
  assert.match(agentIpc, /prepareSubagentPromptAttachments\(/);
  assert.match(agentIpc, /attachments: prepared\.map\(\(attachment\) => attachment\.message\)/);
  // Direct input may be image-only: empty content is valid with attachments.
  assert.match(agentIpc, /!req\.content\.trim\(\) && !req\.attachments\?\.length/);
  // The shared request types carry the staged images.
  assert.match(sharedAgentTypes, /attachments\?: AgentPromptAttachment\[\]/);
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

test("the transcript tab mounts the shared composer surface for direct input", () => {
  assert.match(subagentTranscriptTab, /<footer className="subagent-transcript-composer" data-testid="subagent-panel-footer">/);
  assert.match(subagentTranscriptTab, /<ComposerShell /);
  assert.match(subagentTranscriptTab, /<ComposerInput/);
  assert.match(subagentTranscriptTab, /<ComposerImageStrip/);
  assert.match(subagentTranscriptTab, /<ComposerSendButton/);
  assert.match(subagentTranscriptTab, /subagent-transcript-model-static/);
  // One shared primary action: stop while running, send otherwise.
  assert.match(
    subagentTranscriptTab,
    /<SubagentStopButton delegationId=\{activeDelegationId\} running compact \/>/,
  );
  // Steer/continue dispatch is identity-captured per request in the
  // extracted composer controller the tab mounts.
  assert.match(subagentTranscriptTab, /useSubagentComposerController\(\{/);
  assert.match(subagentComposerController, /captureSteerIdentity\(/);
  assert.match(subagentComposerController, /captureContinueIdentity\(/);
  assert.match(subagentComposerController, /api\.steerSubagent\(/);
  assert.match(subagentComposerController, /api\.continueSubagent\(/);
  // The retired text-only component is gone; its surface lives in the tab.
  assert.doesNotMatch(subagentTranscriptTab, /SubagentDirectInput/);
});
