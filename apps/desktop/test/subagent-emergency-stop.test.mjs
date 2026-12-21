import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/*
 * Regression contract for the per-child emergency stop (ADR 0337 update):
 * the running child offers a user-direct stop at its three historical
 * placements — its task card (non-compact), its transcript-tab footer at
 * the former composer stop slot (compact, chain-latest id), and its dock
 * row (compact sibling) — it renders only for a running local child, and
 * the route main -> sidecar -> runtime kernel carries exactly one
 * delegation id. Send/resume/steer and stop-all must not come back with it.
 */

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

const [
  card,
  tab,
  composerController,
  dock,
  button,
  agentIpc,
  sidecar,
  kernel,
  sharedAgentTypes,
  enLocale,
  zhLocale,
] = await Promise.all([
  read("../src/features/chat/transcript/SubagentTaskCard.tsx"),
  read("../src/components/workpanel/SubagentTranscriptTab.tsx"),
  read("../src/features/chat/composer/hooks/useSubagentComposerController.ts"),
  read("../src/components/SubagentDock.tsx"),
  read("../src/features/chat/transcript/SubagentStopButton.tsx"),
  read("../electron/main/ipc/agent-ipc.ts"),
  read("../../../packages/agent-runtime/src/sidecar.ts"),
  read("../../../packages/agent-runtime/src/subagent-control.ts"),
  read("../../../packages/shared/src/types/agent.ts"),
  read("../../../packages/i18n/src/locales/en/index.ts"),
  read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
]);

const handlerBlock = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `missing ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
};

test("the card mounts the stop button as a sibling, gated on its own running state", () => {
  // `running` excludes the still-creating state: there is no handle to stop
  // before the delegation exists, and none once it settles.
  assert.match(card, /const running = outcome === "running" && !creating;/);
  assert.match(
    card,
    /<SubagentStopButton\s+delegationId=\{delegationId\}\s+running=\{running\}\s+name=\{agentName\}\s*\/>/,
  );
  // Mounted only with a delegation id, and outside (after) the card button:
  // stopping must never trigger the card's own open-transcript click.
  const buttonAt = card.indexOf("<SubagentStopButton");
  const cardCloseAt = card.indexOf("</button>", buttonAt - 2000);
  assert.ok(buttonAt > cardCloseAt && cardCloseAt > 0, "stop button is not a sibling after the card button");
  assert.match(card, /\{delegationId \? \(/);
  // The card slot is the non-compact historical form.
  assert.doesNotMatch(card, /<SubagentStopButton[^>]*compact/);
});

test("the tab mounts the compact stop at the shared primary action, chain-latest", () => {
  // The single running child is derived from the tab's current
  // chain-latest identity, exactly as status/transcript resolve it.
  assert.match(tab, /const activeDelegationId = useMemo\(\s*\n?\s*\(\) => subagentChainLatestDelegationId\(messages, delegationId\),/);
  assert.match(tab, /const running = outcome === "running";/);
  // The shared composer primary action swaps stop for send: while running
  // the slot carries only the compact stop for the chain-latest id.
  assert.match(
    tab,
    /\{primaryAction === "stop" \? \(\s*\n\s*<SubagentStopButton delegationId=\{activeDelegationId\} running compact \/>/,
  );
  assert.match(tab, /<ComposerSendButton/);
  assert.match(tab, /<ComposerShell /);
  assert.match(tab, /<ComposerInput/);
  assert.doesNotMatch(tab, /<Textarea|<textarea/);
  // The tab reaches the stop route only through the shared button; its own
  // sends go to steer/continue, identity-captured per request.
  assert.doesNotMatch(tab, /api\.stopSubagents\(/);
  assert.match(composerController, /api\.steerSubagent\(/);
  assert.match(composerController, /api\.continueSubagent\(/);
  assert.match(composerController, /captureSteerIdentity\(/);
  assert.match(composerController, /captureContinueIdentity\(/);
  // The mount sits inside the composer footer, after the model binding.
  const footerAt = tab.indexOf('data-testid="subagent-panel-footer"');
  const stopAt = tab.indexOf("<SubagentStopButton", footerAt);
  const footerEnd = tab.indexOf("</footer>", footerAt);
  assert.ok(footerAt >= 0 && stopAt > footerAt && stopAt < footerEnd, "tab stop is not inside the footer");
});

test("the dock mounts a compact per-row stop sibling, only on an active row with a delegation id", () => {
  assert.match(dock, /import \{ SubagentStopButton \} from "\.\.\/features\/chat\/transcript\/SubagentStopButton";/);
  assert.match(
    dock,
    /\{agent\.delegationId && agent\.kind === "active" \? \(\s*<SubagentStopButton\s+delegationId=\{agent\.delegationId\}\s+running=\{!agent\.creating\}\s+name=\{agent\.role \|\| title\}\s+compact\s+\/>\s*\) : null\}/,
  );
  // A sibling of the row's open action, never nested inside it, and there is
  // no dock-wide stop in the header or anywhere else in the dock.
  const mainAt = dock.indexOf("subagent-dock-row-main");
  const stopAt = dock.indexOf("<SubagentStopButton", mainAt);
  assert.ok(stopAt > mainAt, "dock stop does not follow the row open action");
  assert.doesNotMatch(dock, /stopAll|Stop all/);
});

test("the button renders only for a running local child and sends exactly one id", () => {
  // A delegation id is structurally required: no stop-all call shape exists.
  assert.match(button, /delegationId: string;/);
  assert.doesNotMatch(button, /delegationId\?:/);
  assert.match(
    button,
    /if \(!running \|\| !localToolsAllowed \|\| !sessionId \|\| source === "remote" \|\| source === "pi-native"\)/,
  );
  // A retained (non-active) pane authorizes against its own session, as in
  // use-chat-session-capability: the source gate must resolve the same
  // effective session id the stop sends to, not the active session's.
  assert.match(button, /const sessionId = useAppStore\(\(state\) => paneSessionId \|\| state\.activeSessionId\);/);
  assert.match(
    button,
    /state\.sessions\.find\(\(session\) => session\.id === \(paneSessionId \|\| state\.activeSessionId\)\)\?\.source/,
  );
  assert.doesNotMatch(button, /session\.id === state\.activeSessionId/);
  // The click captures its exact run first: a late-settling stop targets
  // that run only and never releases a newer run's busy lock.
  assert.match(button, /const targetSessionId = sessionId;/);
  assert.match(button, /const targetDelegationId = delegationId;/);
  assert.match(button, /api\.stopSubagents\(\{ sessionId: targetSessionId, delegationIds: \[targetDelegationId\] \}\)/);
  assert.match(button, /state\.busy\[targetSessionId\] !== targetDelegationId/);
  // Compact is presentational only: tab/dock slots take the shared
  // `stop-btn` box, the card slot adds its 26px class. The id contract is
  // unchanged by the variant.
  assert.match(button, /compact = false,/);
  assert.match(button, /compact\?: boolean;/);
  assert.match(
    button,
    /className=\{compact \? "stop-btn" : "subagent-stop-button stop-btn"\}/,
  );
  // Shared TooltipButton + localized label, per the icon-only-action policy.
  assert.match(button, /<TooltipButton/);
  assert.match(button, /chat\.stopSubagentNamed/);
  assert.match(button, /chat\.stoppingSubagents/);
  assert.match(enLocale, /stopSubagentNamed: "Stop \{\{name\}\}"/);
  assert.match(zhLocale, /stopSubagentNamed:/);
  // No send/resume/stop-all vocabulary leaks into the restored surface.
  assert.doesNotMatch(button, /steerSubagent|continueSubagent|stopAllSubagents/);
});

test("main rejects anything but exactly one id and refuses native-Pi sessions", () => {
  const block = handlerBlock(
    agentIpc,
    "handle(IPC.invoke.agentStopSubagents,",
    "handle(IPC.invoke.agentStop,",
  );
  assert.match(block, /req\.delegationIds\.length !== 1/);
  assert.match(block, /rejectNativeAgentOperation\(req\.sessionId\)/);
  assert.match(block, /sidecar\.call<AgentStopSubagentsResponse>\("agent\.stopSubagents",/);
  assert.match(block, /delegationIds: \[req\.delegationIds\[0\]\.trim\(\)\]/);
  // The shared type makes the id list required, so an omitted list is not
  // even representable by a typed caller.
  assert.match(sharedAgentTypes, /delegationIds: string\[\];/);
  assert.doesNotMatch(sharedAgentTypes, /AgentStopSubagentsRequest = \{[^}]*delegationIds\?:/);
});

test("the sidecar forwards exactly one id to the runtime stop kernel", () => {
  const block = handlerBlock(sidecar, 'case "agent.stopSubagents": {', 'case "agent.stop": {');
  assert.match(block, /ids\.length !== 1/);
  assert.match(block, /runtime\.stopSubagents\(\[ids\[0\]\.trim\(\)\]\)/);
  // No live runtime (unknown session, or a native-Pi session which never
  // enters the runtime map) fails instead of reaching any child.
  assert.match(block, /if \(!runtime\) throw new Error\("No active runtime for this session"\);/);
});

test("the kernel stops only records that are still running", () => {
  // The final gate, shared with the model's TaskStop: an explicit id whose
  // record settled (or does not exist) matches nothing and stops nothing.
  assert.match(
    kernel,
    /\.filter\(\s*\(record\): record is DelegationRecord =>\s*record !== undefined && record\.status === "running",?\s*\)/,
  );
  assert.match(kernel, /export async function stopSubagentRecords\(/);
});
