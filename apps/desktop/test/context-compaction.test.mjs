import {
  readStoreSource,
  readStoreModule,
  readTranscriptSource,
  readMainSource,
  readSharedTypesSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  protocol,
  types,
  main,
  api,
  store,
  events,
  runtime,
  commands,
  hostRpc,
  hostPermissions,
  hostSessions,
  hostTranscripts,
  transcript,
  inspector,
  turns,
  styles,
  enLocale,
  subagent,
  subagentContext,
  contextBudget,
  delegationHistory,
  compactionTail,
  subagentProgress,
  subagentResume,
  racpSchema,
  taskFlowCheckpoint,
  runtimeService,
  remoteBackend,
] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  readSharedTypesSource(),
  readMainSource(),
  read("../src/lib/api.ts"),
  readStoreSource(),
  readStoreModule("slices/events-slice.ts"),
  read("../../../packages/agent-runtime/src/runtime.ts"),
  read("../electron/main/builtin-commands.ts"),
  read("../../../crates/host-core/src/rpc/mod.rs"),
  read("../../../crates/host-core/src/permissions.rs"),
  read("../../../crates/host-core/src/sessions.rs"),
  read("../../../crates/host-core/src/transcripts.rs"),
  readTranscriptSource(),
  read("../src/components/ContextUsageInspector.tsx"),
  read("../src/lib/assistant-turns.ts"),
  loadStyles(),
  read("../../../packages/i18n/src/locales/en/index.ts"),
  read("../../../packages/agent-runtime/src/subagent.ts"),
  read("../../../packages/agent-runtime/src/subagent-context.ts"),
  read("../../../packages/agent-runtime/src/context-budget.ts"),
  read("../../../packages/agent-runtime/src/delegation-history.ts"),
  read("../../../packages/agent-runtime/src/compaction-tail.ts"),
  read("../../../packages/agent-runtime/src/subagent-progress.ts"),
  read("../../../packages/agent-runtime/src/subagent-resume.ts"),
  read("../../../packages/shared/src/racp.ts"),
  read("../../../packages/host-runtime/src/task-flow-checkpoint.ts"),
  read("../../../packages/host-runtime/src/runtime-service.ts"),
  read("../electron/main/remote/remote-backend.ts"),
]);

test("legacy compact surfaces stay registered as explicit retired errors (ADR 0355)", () => {
  assert.match(protocol, /PROTOCOL_VERSION = 11/);
  // The wire channel and record types stay for compatibility with older
  // clients and stored records; invoking them never generates a summary.
  assert.match(protocol, /agentCompact:\s*"pi-desktop\/agent\/compact"/);
  assert.match(types, /type ContextCompactionRecord/);
  assert.match(types, /type: "compaction_start"/);
  assert.match(types, /type: "compaction_end"/);
  assert.match(types, /fallback\?: ContextCompactionFallback/);
  assert.match(main, /handle\(IPC\.invoke\.agentCompact[\s\S]*?CONTEXT_COMPACTION_RETIRED/);
  assert.doesNotMatch(main, /sidecar\.call\("agent\.compact"/);
  assert.doesNotMatch(api, /compact:\s*\(req: AgentCompactRequest\)/);
  assert.doesNotMatch(commands, /slash:\s*"compact"/);
  assert.match(hostRpc, /"session\.appendCompaction"/);
});

test("turn_end remains a per-tool-turn boundary rather than a terminal run state", () => {
  assert.match(
    store,
    /event\.type === "agent_end" \|\|\s*event\.type === "error"/,
  );
  assert.doesNotMatch(
    store,
    /event\.type === "agent_end" \|\|\s*event\.type === "turn_end"/,
  );
  assert.match(store, /case "agent_end":[\s\S]*?isRunning: false/);
  // turn_end only drops the calls the turn never ran; it still never ends the
  // session's run state.
  assert.match(store, /case "turn_end":[\s\S]{0,600}?clearLivePreparedTools/);
  assert.doesNotMatch(store, /case "turn_end":\s*break/);
  assert.doesNotMatch(store, /case "turn_end":[^}]{0,200}isRunning: false/);
});

test("the true hard limit stops the turn actionably; no summary machinery remains", () => {
  assert.match(runtime, /prepareNextTurnWithContext/);
  assert.match(runtime, /budget\.tokens >= budget\.hardLimit/);
  assert.match(runtime, /CONTEXT_TOO_LARGE_MESSAGE/);
  assert.match(runtime, /CHECKPOINT_TRUNCATION_MARKER/);
  assert.match(
    compactionTail,
    /checkpoint truncated: this message crossed the retained context budget/,
  );
  // Automatic threshold compaction, overflow compressed retry, the model's
  // new_context tool, and budget reminders are all retired (ADR 0355).
  assert.doesNotMatch(runtime, /pendingOverflow/);
  assert.doesNotMatch(runtime, /overflowRecoveryInProgress/);
  assert.doesNotMatch(runtime, /canRecoverOverflow/);
  assert.doesNotMatch(runtime, /CONTEXT_COMPACTION_TOOL_NAME = "new_context"/);
  assert.doesNotMatch(runtime, /function contextBudgetReminder\(/);
  assert.doesNotMatch(runtime, /function contextFallbackReminder\(/);
  assert.doesNotMatch(runtime, /pendingModelCompaction/);
  assert.doesNotMatch(runtime, /runCompaction\(/);
  assert.doesNotMatch(hostPermissions, /plan_mode_allows|is_contract_mode/);
});

test("a delegate gets the session's turn-boundary budget protection (ADR 0299)", () => {
  // The delegate Agent wires the same hook the session does, and the budget
  // comes from the shared module evaluated against the run's resolved model.
  assert.match(subagent, /prepareNextTurnWithContext:\s*\(context, signal\)\s*=>/);
  assert.match(subagent, /from "\.\/context-budget\.js"/);
  assert.match(subagent, /contextBudgetFor\(/);
  // Terminal failure is the actionable delegate code, never the provider's
  // raw overflow text; the remap happens only after fallback had its chance.
  assert.match(subagent, /"SUBAGENT_CONTEXT_OVERFLOW"/);
  assert.match(subagent, /subagentContextOverflowError\(this\.provider\.modelId\)/);
  assert.match(subagent, /error\.code === "CONTEXT_TOO_LARGE"/);
  // Fallback alternatives are re-evaluated against their own window before
  // switching; one that cannot fit is skipped with the reason recorded.
  assert.match(subagent, /contextBudgetFor\(binding\.model, carried\)/);
  assert.match(
    subagent,
    /budget\.tokens >= budget\.hardLimit[\s\S]*?recordModelFailure\(identity/,
  );
  // The run result reports compaction and degradation additively, and the
  // lifecycle details the parent sees carry both flags (ADR 0299 decision 4).
  assert.match(subagent, /contextCompactions\?: number/);
  assert.match(subagent, /contextDegraded\?: boolean/);
  assert.match(subagentProgress, /contextCompactions: record\.result\.contextCompactions/);
  assert.match(subagentProgress, /contextDegraded: record\.result\.contextDegraded/);
  // A resumed chain is seeded within the delegate's own budget (decision 7):
  // the budget comes from the resumed run's model, reaches both seed paths,
  // and each truncates against its hard limit so the oldest tool call/result
  // pairs leave first and a stripped carrier stops claiming "toolUse".
  assert.match(subagentResume, /const budget = contextBudgetLimitsFor\(model\);/);
  assert.match(
    subagentResume,
    /seedDelegateMessages\(\{ originalTask, rows, provider, model, budget \}\)/,
  );
  assert.match(subagentResume, /seedHandoffCheckpointMessages\(\{[\s\S]{0,220}?budget,/);
  assert.match(
    delegationHistory,
    /truncateSeededMessages\(history, options\.budget\.hardLimit\)/,
  );
  assert.match(delegationHistory, /\.\.\.message, content, stopReason: "stop"/);
  // The compaction itself uses the runtime-owned preparation, the session's
  // retention rule, and the degradation ladder of decision 4.
  assert.match(subagentContext, /prepareCompaction\(/);
  assert.match(subagentContext, /generateSummaryWithUsage\(/);
  assert.match(subagentContext, /contextBudgetFor\(model,/);
  assert.match(subagentContext, /delegateRetentionMode/);
  assert.match(subagentContext, /\? "active_turn"\s*: "completed_turn"/);
  assert.match(subagentContext, /degradedDelegateMessages/);
  // Delegate compaction is in-memory only: no host persistence, no transcript.
  assert.doesNotMatch(subagentContext, /appendCompaction|host\.call/);
});

test("every checkpoint is durable, not just the newest one", () => {
  // One transcript row per compaction needs the whole chain to survive a
  // restart, a rewrite, and a fork.
  assert.match(types, /compactions\?: ContextCompactionRecord\[\]/);
  assert.match(hostTranscripts, /pub fn read_compactions\(/);
  assert.match(hostTranscripts, /pub fn write_transcript_with_compactions\(/);
  assert.doesNotMatch(hostTranscripts, /pub fn read_latest_compaction\(/);
  assert.match(hostSessions, /pub compactions: Vec<CompactionRecord>/);
  assert.match(hostSessions, /compaction: compactions\.last\(\)\.cloned\(\)/);
  // The chain is validated against the durable rows themselves: a record that
  // no longer matches the transcript is dropped instead of projected. The
  // exact call site is private; the argument contract is the invariant.
  assert.match(hostSessions, /compaction_valid_for_records\(record, records\)/);
  assert.match(
    hostSessions,
    /\.filter_map\(\|record\| clone_compaction_for_fork\(record, &message_ids, &tool_call_ids\)\)/,
  );
});

test("retained-tail shaping survives only as legacy replay normalization", () => {
  // New checkpoints are built by rebuild/undo (task-flow-rebuild.ts); the
  // runtime keeps only the replay-side normalization for stored records:
  // at most the latest user message past a summary boundary.
  assert.match(contextBudget, /COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS = 20_000/);
  assert.match(runtime, /type CompactionRetentionMode = "active_turn" \| "completed_turn"/);
  assert.match(runtime, /function retainedTailForContext\(/);
  assert.match(runtime, /compactionRetentionMode\(details\) === "completed_turn"/);
  assert.doesNotMatch(runtime, /private codexShapedPreparation\(/);
  assert.doesNotMatch(runtime, /function selectRetainedUserMessages\(/);
  assert.doesNotMatch(runtime, /fairToolResultTokenBudgets/);
  assert.doesNotMatch(runtime, /CHECKPOINT_TAIL_SAFETY_TOKENS/);
});

test("the summary/fresh-window compaction strategies are retired, records still decode", () => {
  // ADR 0355 retires both strategy families for new checkpoints; stored
  // summary and fresh_window records keep their replay path above.
  assert.doesNotMatch(runtime, /type CompactionStrategy = "summary" \| "fresh_window"/);
  assert.doesNotMatch(runtime, /PI_DESKTOP_COMPACTION_STRATEGY === "fresh_window"/);
  assert.doesNotMatch(runtime, /private buildRolloverCheckpoint\(/);
  assert.doesNotMatch(runtime, /CONTEXT_ROLLOVER_SUMMARY/);
  assert.doesNotMatch(types, /compactionStrategy/);
  assert.doesNotMatch(enLocale, /compactionStrategy/);
});

test("no compaction runs ahead of or at the hard boundary", () => {
  assert.doesNotMatch(runtime, /maybeStartBackgroundCompaction/);
  assert.doesNotMatch(runtime, /pendingBackgroundCheckpoint/);
  assert.doesNotMatch(runtime, /BACKGROUND_COMPACTION_LIMIT_RATIO/);
  assert.doesNotMatch(runtime, /phase: "background"/);
  assert.doesNotMatch(runtime, /private async buildCheckpoint\(/);
  assert.doesNotMatch(runtime, /private async installCheckpoint\(/);
  assert.doesNotMatch(runtime, /generateCompaction/);
  // The boundary itself is a terminal, actionable CONTEXT_TOO_LARGE stop.
  assert.match(
    runtime,
    /budget\.tokens >= budget\.hardLimit[\s\S]{0,200}CONTEXT_TOO_LARGE/,
  );
});

test("compaction lifecycle keeps the renderer busy until its actual terminal event", () => {
  assert.doesNotMatch(types, /ContextCompactionPhase/);
  // The run-state lifecycle lives in the events slice: a compaction start is a
  // running session, and only its own terminal event clears that state.
  assert.match(events, /event\.type === "compaction_start"\s*\)/);
  assert.match(
    events,
    /case "compaction_end":[\s\S]{0,400}?if \(event\.reason === "manual"\) set\(\{ isRunning: false \}\)/,
  );
  assert.match(
    events,
    /event\.type === "compaction_end" &&\s*event\.reason === "manual" &&[\s\S]{0,400}?!isTaskFlowCompaction\(event\)/,
  );
  assert.match(
    events,
    /case "compaction_start":\s*set\(\{ isRunning: true \}\)/,
  );
  // A task-flow rebuild settles through its own pending record, so the
  // ordinary compaction copy never speaks for it.
  assert.match(
    events,
    /case "compaction_end":[\s\S]{0,300}?if \(isTaskFlowCompaction\(event\)\) break;/,
  );
  assert.match(store, /pendingContextRebuilds: ContextRebuildPendingMap/);
  assert.match(events, /contextCompaction\.recovered/);
});

test("every compaction announces itself once, on top of the specific toasts", () => {
  const compactionEnd =
    events.match(/case "compaction_end":[\s\S]*?\n        case "agent_end":/)?.[0] ??
    "";
  assert.ok(compactionEnd.length > 0, "compaction_end handler not found");
  // Codex warns after every compaction; ours is unconditional and lands before
  // the three that describe something more specific.
  assert.match(
    compactionEnd,
    /if \(event\.ok\) \{[\s\S]*?get\(\)\.showToast\(i18n\.t\("contextCompaction\.longThreadWarning"\), \{\s*variant: "warning",\s*\}\);/,
  );
  assert.match(
    compactionEnd,
    /if \(event\.fallback\) \{\s*get\(\)\.showToast\(i18n\.t\("contextCompaction\.recovered"\)/,
  );
  assert.match(
    compactionEnd,
    /else if \(event\.reason === "overflow"\) \{\s*get\(\)\.showToast\(\s*i18n\.t\("contextCompaction\.retrying"\)/,
  );
  assert.match(
    compactionEnd,
    /else if \(event\.reason === "manual"\) \{\s*get\(\)\.showToast\(i18n\.t\("contextCompaction\.completed"\)/,
  );
  assert.equal(
    compactionEnd.match(/showToast/g)?.length,
    5,
    "unexpected number of compaction toasts",
  );
  assert.match(enLocale, /longThreadWarning:/);
});

test("legacy fallback checkpoints still replay their retained window (ADR 0355)", () => {
  // No new fallback checkpoint is ever built; stored ones keep the replay
  // shapes that restore a non-empty context after a runtime rebuild.
  assert.match(compactionTail, /export function selectRecentTail\(/);
  assert.match(compactionTail, /export function replayRetainedTail\(/);
  assert.match(
    compactionTail,
    /COMPACTION_RETAINED_TAIL_SHAPE = "recent_window"/,
  );
  assert.match(runtime, /if \(replayedTailShape\(details\)\)/);
  assert.match(compactionTail, /REPLAYED_TAIL_SHAPES\.has\(shape\)/);
  assert.doesNotMatch(runtime, /fallbackRetainedTail/);
  assert.doesNotMatch(runtime, /private planSummaryRequests\(/);
  assert.doesNotMatch(runtime, /private async generateChunkedCompaction\(/);
});

test("the fallback marker stays exported for legacy record decoding", () => {
  assert.match(runtime, /COMPACTION_FALLBACK_MARKER/);
  assert.doesNotMatch(runtime, /fallback: "retained_tail" satisfies ContextCompactionFallback,/);
});

test("the transcript shows one row per compaction, the inspector the newest", () => {
  assert.match(types, /type ContextCompactionMark = ContextCompactionStatus & \{/);
  assert.match(types, /mark\?: ContextCompactionMark/);
  // The generation counter and the family both ride inside the opaque details
  // value, so the host persists them without a record schema change.
  assert.match(runtime, /checkpointDetailsWithGeneration/);
  // The success mark is derived from the checkpoint (precomputed before the
  // durable append, recomputed only for an adopted host stamp) and carried
  // on compaction_end; its full payload is proven behaviorally by the
  // agent-runtime rebuild tests, which assert the emitted mark equals
  // contextCompactionMark(checkpoint) for the filed record.
  assert.match(runtime, /const candidateMark = contextCompactionMark\(checkpoint\);/);
  assert.match(runtime, /let mark = candidateMark;/);
  assert.match(runtime, /type: "compaction_end",\s*reason,\s*ok: true,[\s\S]*?\n\s+mark,\s*\n\s+\}\);/);
  // Both the durable records and the live event feed the same per-session list.
  assert.match(store, /sessionCompactions: Record<string, \(ContextCompactionMark & \{ summary\?: string \}\)\[\]>/);
  assert.match(store, /rememberSessionCompactions\(id, detail\.session\)/);
  assert.match(store, /event\.type === "compaction_end" && event\.ok && event\.mark/);
  assert.match(store, /withCompactionMark\(/);
  assert.match(store, /withoutRecordKey\(state\.sessionCompactions, id\)/);
  // One transcript row each, anchored on the message the checkpoint covers.
  assert.match(turns, /\{ kind: "compaction"; mark: ContextCompactionMark \}/);
  assert.match(turns, /anchored\.get\(message\.id\)/);
  assert.match(transcript, /function CompactionRow\(\{ mark \}/);
  assert.match(transcript, /chat\.compactionRow/);
  assert.match(transcript, /mark\.summarized/);
  assert.match(transcript, /chat\.compactionRowNoSummary/);
  // A retained-tail recovery is labelled as a failed summary, never as a
  // summary of N tokens (#543).
  assert.match(transcript, /mark\.fallback/);
  assert.match(transcript, /chat\.compactionRowSummaryFailed/);
  assert.match(styles, /\.transcript-compaction-row \{/);
  // The inspector keeps its own line, fed by the newest real compaction: a
  // rebuild and its inverse are operations over that baseline, so neither
  // replaces the figure the inspector reports.
  assert.match(
    inspector,
    /state\.sessionCompactions\[state\.activeSessionId\]/,
  );
  assert.match(inspector, /latestWindowCompactionMark\(sessionMarks\)/);
  assert.match(inspector, /chat\.usageCompaction/);
  assert.match(enLocale, /usageCompaction:/);
  assert.match(enLocale, /compactionRow:/);
});

test("task-context rebuild is queued on every transport and never mistaken for applied", () => {
  // One channel name across local IPC, the control plane, and RACP: a queued
  // rebuild must not drift into a second spelling per transport.
  assert.match(protocol, /agentRebuildContext:\s*"pi-desktop\/agent\/rebuildContext"/);
  assert.match(main, /handle\(IPC\.invoke\.agentRebuildContext/);
  assert.match(main, /sidecar\.call\("agent\.rebuildContext"/);
  // The local handler has no idle guard: the runtime queues the request and
  // installs the checkpoint at its own safe boundary.
  const rebuild = main.slice(
    main.indexOf("handle(IPC.invoke.agentRebuildContext,"),
    main.indexOf("\n  handle(", main.indexOf("handle(IPC.invoke.agentRebuildContext,") + 1),
  );
  assert.doesNotMatch(rebuild, /activeTurns\.has\(req\.sessionId\)/);
  assert.match(rebuild, /rejectNativeAgentOperation\(req\.sessionId\)/);
  assert.match(rebuild, /resolveAgentRuntimeLaunch/);
  assert.match(rebuild, /setProjectInstructionRoot/);
  // Only an uncertain transport deadline reconciles, and only against a
  // newly landed rebuild checkpoint: admission is not installation. Manual
  // rebuilds are the single hybrid action, so the handler reads and forwards
  // no mode and injects no legacy default; the reconcile recognizes the
  // rebuild family (legacy or hybrid) independent of any requested mode.
  assert.match(rebuild, /if \(!isRpcTimeoutError\(error\)\) throw error;/);
  assert.doesNotMatch(rebuild, /DEFAULT_CONTEXT_REBUILD_MODE/);
  assert.doesNotMatch(rebuild, /req\.mode/);
  assert.doesNotMatch(rebuild, /rebuildMode:\s*mode/);
  assert.match(rebuild, /rebuildCheckpointId\(detail\.session\)/);
  assert.match(rebuild, /rebuildCheckpointId\(settled\.session\)/);
  assert.match(rebuild, /landed === null \|\| landed === startedWith/);
  // Admission is bounded: the launch and the deadline reconcile read only
  // the one-row tail, never the whole transcript. The installed checkpoint
  // saturates that tail read, so its identity is unchanged.
  assert.equal((rebuild.match(/"session\.get"/g) ?? []).length, 2, "rebuild reads the session at admission and at reconcile");
  assert.equal((rebuild.match(/messageLimit:\s*1/g) ?? []).length, 2, "every rebuild session read is bounded to one row");
  assert.doesNotMatch(rebuild, /"session\.get",\s*\{\s*id: req\.sessionId,?\s*\}/);
  assert.match(taskFlowCheckpoint, /TASK_FLOW_STRATEGY = "task_flow"/);
  // The checkpoint's projection is read through the shared normalizer, so an
  // absent or unknown recorded mode cannot be promoted into another one.
  assert.match(taskFlowCheckpoint, /mode: ContextRebuildMode = DEFAULT_CONTEXT_REBUILD_MODE/);
  assert.match(taskFlowCheckpoint, /contextRebuildMode\(checkpoint\.details\) === mode/);
  assert.match(runtimeService, /DEFAULT_CONTEXT_REBUILD_MODE/);
  // The same queued semantics exist on the Host runtime path, which forwards
  // the requested mode and reconciles against that mode's checkpoint.
  assert.match(runtimeService, /async rebuildContext\(\s*sessionId: string,\s*mode: ContextRebuildMode = DEFAULT_CONTEXT_REBUILD_MODE,\s*anchorMessageId\?: string,?\s*\)/);
  assert.match(runtimeService, /sidecar\.call<\{ accepted\?: boolean \}>\("agent\.rebuildContext"/);
  assert.match(runtimeService, /taskFlowCheckpointId\(detail\.session, mode\)/);
  assert.match(runtimeService, /taskFlowCheckpointId\(settled\.session, mode\)/);
  // The Host-runtime admission path is bounded the same way: both of its
  // session reads stay on the one-row tail.
  const runtimeRebuild = runtimeService.slice(
    runtimeService.indexOf("async rebuildContext("),
    runtimeService.indexOf("async undoContextRebuild("),
  );
  assert.equal((runtimeRebuild.match(/"session\.get"/g) ?? []).length, 2, "runtime rebuild reads the session at admission and at reconcile");
  assert.equal((runtimeRebuild.match(/messageLimit:\s*1/g) ?? []).length, 2, "every runtime rebuild session read is bounded to one row");
  assert.doesNotMatch(
    runtimeService.slice(
      runtimeService.indexOf("async rebuildContext("),
      runtimeService.indexOf("async getStatus("),
    ),
    /activeTurns\.has\(sessionId\)/,
  );
  // The command entry is discoverable as `/rebuild` and its title is an i18n
  // key the renderer resolves.
  assert.match(commands, /id: "builtin\.agent\.rebuildContext"/);
  assert.match(commands, /slash: "rebuild"/);
  assert.match(commands, /title: "commands\.rebuildContext"/);
  // Remote parity: the desktop forwards the same method, and the Host profile
  // requires a controller role while never claiming the rebuild applied.
  assert.match(remoteBackend, /IPC\.invoke\.agentRebuildContext/);
  assert.match(remoteBackend, /"session\/rebuildContext"/);
  assert.match(remoteBackend, /accepted\?\.accepted === true/);
  assert.match(racpSchema, /"session\/rebuildContext": \{ role: "controller", profile: "remote-host", mutation: true \}/);
});

test("task-context rebuild undo is the same queued contract on every transport", () => {
  // One channel name, one method name, one RACP operation: the inverse must
  // not drift into a second spelling per transport.
  assert.match(protocol, /agentUndoContextRebuild:\s*"pi-desktop\/agent\/undoContextRebuild"/);
  assert.match(main, /handle\(IPC\.invoke\.agentUndoContextRebuild/);
  assert.match(main, /sidecar\.call\("agent\.undoContextRebuild"/);
  // The inverse is queued, never preempted: no idle guard, and the same
  // native-session, project-root, permission, and launch fences.
  const undo = main.slice(
    main.indexOf("handle(IPC.invoke.agentUndoContextRebuild,"),
    main.indexOf("\n  handle(", main.indexOf("handle(IPC.invoke.agentUndoContextRebuild,") + 1),
  );
  assert.ok(undo.length > 0, "the undo handler is registered");
  assert.doesNotMatch(undo, /activeTurns\.has\(req\.sessionId\)/);
  assert.match(undo, /rejectNativeAgentOperation\(req\.sessionId\)/);
  assert.match(undo, /resolveAgentRuntimeLaunch/);
  assert.match(undo, /setProjectInstructionRoot/);
  // Only an uncertain transport deadline reconciles, and only against the
  // inverse checkpoint: no earlier rebuild is replayed and no stack crosses
  // the transport, so a refused undo is repeated as `accepted: false`.
  assert.match(undo, /if \(!isRpcTimeoutError\(error\)\) throw error;/);
  assert.match(undo, /contextRestoreCheckpointId\(detail\.session\)/);
  assert.match(undo, /contextRestoreCheckpointId\(settled\.session\)/);
  assert.match(undo, /landed === null \|\| landed === startedWith/);
  assert.match(undo, /accepted: result\?\.accepted !== false/);
  // The inverse admission is bounded the same way on both transports.
  assert.equal((undo.match(/"session\.get"/g) ?? []).length, 2, "undo reads the session at admission and at reconcile");
  assert.equal((undo.match(/messageLimit:\s*1/g) ?? []).length, 2, "every undo session read is bounded to one row");
  assert.doesNotMatch(undo, /"session\.get",\s*\{\s*id: req\.sessionId,?\s*\}/);
  assert.match(taskFlowCheckpoint, /CONTEXT_RESTORE_STRATEGY = "context_restore"/);
  // The same queued semantics exist on the Host runtime path.
  assert.match(runtimeService, /async undoContextRebuild\(sessionId: string\)/);
  assert.match(runtimeService, /sidecar\.call<\{ accepted\?: boolean \}>\("agent\.undoContextRebuild"/);
  const runtimeUndo = runtimeService.slice(
    runtimeService.indexOf("async undoContextRebuild("),
    runtimeService.indexOf("async getStatus("),
  );
  assert.equal((runtimeUndo.match(/"session\.get"/g) ?? []).length, 2, "runtime undo reads the session at admission and at reconcile");
  assert.equal((runtimeUndo.match(/messageLimit:\s*1/g) ?? []).length, 2, "every runtime undo session read is bounded to one row");
  assert.doesNotMatch(
    runtimeService.slice(
      runtimeService.indexOf("async undoContextRebuild("),
      runtimeService.indexOf("async getStatus("),
    ),
    /activeTurns\.has\(sessionId\)/,
  );
  // Remote parity: the desktop forwards the same method, and the Host profile
  // requires a controller role while never pretending a refusal applied.
  assert.match(remoteBackend, /IPC\.invoke\.agentUndoContextRebuild/);
  assert.match(remoteBackend, /"session\/undoContextRebuild"/);
  assert.match(racpSchema, /"session\/undoContextRebuild": \{ role: "controller", profile: "remote-host", mutation: true \}/);
});
