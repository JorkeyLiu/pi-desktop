#!/usr/bin/env node
// Context-lifecycle variants the baseline handoff runner
// (`scripts/e2e-main-self-handoff.mjs`, phases A–F) does not reach. That
// runner stays the baseline; this thin entry routes one
// mode per invocation to its responsibility module under
// `scripts/e2e/context-lifecycle/` (shared fixture + one module per mode):
//
//   delegate-running  Main handoff WHILE a real Task delegate is already
//                     running (held at a fixture gate): same delegation id
//                     survives the install, its report is delivered via
//                     TaskWait in the post-handoff continuation. No sleeps.
//   delegate-self-handoff Child-owned runtime handoff: main handoff off,
//                     subagent tool-calls=1 is set via genuine settings
//                     IPC before openSession; the delegate's first Read
//                     crosses the threshold, one isolated summary fires
//                     and installs "[Delegated-task handoff 1]" on the
//                     same model, and its final report reaches the
//                     parent's TaskWait under the same delegation id.
//   restart-immediate Quit + relaunch immediately after a MAIN handoff
//                     installs (no manual rebuild first): durable
//                     `details.mainHandoff` identity/generation, effective
//                     injection + post-boundary raw tail, untouched raw
//                     transcript, then a genuine renderer reload proving
//                     panel/undo state comes from durable state.
//   percent-trigger   Percent mode end to end on an explicitly configured
//                     250k window: 100% control (no summary/checkpoint)
//                     over a ~20k seeded history, then 1% = 2,500 tokens
//                     fires exactly one isolated summary and installs.
//   summary-failures  Summary failure bounds: abort while the isolated
//                     summary is held in flight (nothing installs,
//                     original context retained, followup accepted), and
//                     malformed/HTTP-500 exhaustion (actual summary sends
//                     bounded by the raw max of 3 per unchanged boundary,
//                     no install, no stuck idle).
//   anchored-rebuild  Anchored hybrid rebuild via real
//                     `agentRebuildContext` (no mode on the wire; legacy
//                     key kept): `throughMessageId = anchor`, the finalized
//                     answer kept in the message-flow head, the unanswered
//                     anchor turn folded to a historical receipt in the
//                     task tail, rows strictly after the anchor verbatim
//                     raw in the provider suffix.
//   queued-anchored   Same anchored rebuild QUEUED while a held user turn
//                     is in flight: installs at the safe boundary with
//                     `throughMessageId = anchor`, a persisted `source`
//                     that is absent or names the anchor (never the
//                     capture's last row — the host CONFLICT), and the
//                     held turn's rows verbatim in the raw suffix.
//   busy-divider      Unanchored hybrid rebuild QUEUED while TaskWait is
//                     gated on a held delegate (legacy key kept): the frozen
//                     cut is the last safely-closed row, the TaskWait pair is
//                     the untouched waiting batch behind it. Asserts the
//                     durable logical anchor, the raw pair replayed
//                     exactly once after the single notice, and the
//                     VISIBLE divider after the Task result / before
//                     every waiting fragment — live, after a genuine
//                     renderer reload, and after quit + relaunch.
//   busy-message-flow Unanchored hybrid rebuild QUEUED while a live
//                     turn's next-batch request is held at the provider
//                     gate (legacy key kept): history through the latest
//                     finalized reply keeps only formal replies, the
//                     current turn's progress and a
//                     payload-free receipt for its closed batch survive
//                     the install, the in-flight and later tool results
//                     land verbatim once with no extra input, and the
//                     same split replays after a quit + relaunch.
//
// Environment: built Desktop (`apps/desktop/out`), host-core binary, fresh
// temp HOME/data/profile/project, loopback scripted model only. No real
// provider, paid API, user desktop, or `verify:ui:*`.
// `PI_CONTEXT_LIFECYCLE_KEEP=1` keeps the temp root.
import { repositoryRoot } from "./e2e/boot.mjs";
import { captureProvenance, requireRunnableTree } from "./e2e/taskflow-harness.mjs";
import { runDelegateRunning } from "./e2e/context-lifecycle/delegate-running.mjs";
import { runDelegateSelfHandoff } from "./e2e/context-lifecycle/delegate-self-handoff.mjs";
import { RESUMED_CHAIN_VISIBLE_REASON, runDelegateResumedChain } from "./e2e/context-lifecycle/delegate-resumed-chain.mjs";
import { runRestartImmediate } from "./e2e/context-lifecycle/restart-immediate.mjs";
import { runPercentTrigger } from "./e2e/context-lifecycle/percent-trigger.mjs";
import { runSummaryFailures } from "./e2e/context-lifecycle/summary-failures.mjs";
import { runAnchoredRebuild } from "./e2e/context-lifecycle/anchored-rebuild.mjs";
import { runQueuedAnchored } from "./e2e/context-lifecycle/queued-anchored.mjs";
import { runBusyMessageFlow } from "./e2e/context-lifecycle/busy-message-flow.mjs";
import { runBusyDivider } from "./e2e/context-lifecycle/busy-divider.mjs";

const SCENARIO = "E2E-CONTEXT-LIFECYCLE";
const root = repositoryRoot();
const keep = process.env.PI_CONTEXT_LIFECYCLE_KEEP === "1";
const modeArg = process.argv[2] ?? "delegate-running";
// Bounded explicit visible opt-in: only the resumed-chain scenario may
// show a real window, and only when the --visible flag is passed explicitly
// (default stays hidden; inherited PI_E2E_SHOW is stripped by e2eEnv).
const visibleFlag = process.argv.includes("--visible");
const visible = visibleFlag ? { reason: RESUMED_CHAIN_VISIBLE_REASON } : null;
if (visibleFlag && modeArg !== "delegate-resumed-chain") {
  throw new Error("--visible is bounded to delegate-resumed-chain only (got mode " + JSON.stringify(modeArg) + ")");
}

const runners = {
  "delegate-running": runDelegateRunning,
  "delegate-self-handoff": runDelegateSelfHandoff,
  "delegate-resumed-chain": runDelegateResumedChain,
  "summary-failures": runSummaryFailures,
  "restart-immediate": runRestartImmediate,
  "percent-trigger": runPercentTrigger,
  "anchored-rebuild": runAnchoredRebuild,
  "queued-anchored": runQueuedAnchored,
  "busy-message-flow": runBusyMessageFlow,
  "busy-divider": runBusyDivider,
};
if (!(modeArg in runners)) {
  throw new Error(`unknown context-lifecycle mode ${JSON.stringify(modeArg)}; expected one of ${Object.keys(runners).join(", ")}`);
}

runners[modeArg]({ keep, modeArg, visible })
  .then((evidence) => {
    const tree = requireRunnableTree();
    console.log(`RESULT ${JSON.stringify({ ...captureProvenance({ scenario: SCENARIO, root, tree, paths: { dataDir: "", profileDir: "", projectDir: "" } }), mode: modeArg, status: "PASS", evidence })}`);
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 5).join(" | ") : String(error);
    console.error(`RESULT ${JSON.stringify({ scenario: SCENARIO, mode: modeArg, status: "FAIL", reason: failure })}`);
    process.exitCode = 1;
  });
