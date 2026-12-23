#!/usr/bin/env node
// Context-lifecycle variants the baseline handoff runner
// (`scripts/e2e-main-self-handoff.mjs`, phases A–F) does not reach. That
// runner stays the baseline and is untouched; this thin entry routes one
// mode per invocation to its responsibility module under
// `scripts/e2e/context-lifecycle/` (shared fixture + one module per mode):
//
//   delegate-running  Main handoff WHILE a real Task delegate is already
//                     running (held at a fixture gate): same delegation id
//                     survives the install, its report is delivered via
//                     TaskWait in the post-handoff continuation. No sleeps.
//   restart-immediate Quit + relaunch immediately after a MAIN handoff
//                     installs (no manual rebuild first): durable
//                     `details.mainHandoff` identity/generation, effective
//                     injection + post-boundary raw tail, untouched raw
//                     transcript, then a genuine renderer reload proving
//                     panel/undo state comes from durable state.
//   percent-trigger   Percent mode end to end on the default 128k window:
//                     100% control (no ask/checkpoint) then 1% = 1,280
//                     tokens exact (ask's own figure), relaunch-proven.
//   anchored-rebuild  Anchored rebuild via real `agentRebuildContext` for
//                     task_flow + message_flow: `throughMessageId = anchor`,
//                     anchor turn folded to a historical receipt in the
//                     projected head/tail, rows strictly after the anchor
//                     verbatim raw in the provider suffix.
//   queued-anchored   Same anchored rebuild QUEUED while a held user turn
//                     is in flight: installs at the safe boundary with
//                     `throughMessageId = anchor`, a persisted `source`
//                     that is absent or names the anchor (never the
//                     capture's last row — the host CONFLICT), and the
//                     held turn's rows verbatim in the raw suffix.
//
// Environment: built Desktop (`apps/desktop/out`), host-core binary, fresh
// temp HOME/data/profile/project, loopback scripted model only. No real
// provider, paid API, user desktop, or `verify:ui:*`.
// `PI_CONTEXT_LIFECYCLE_KEEP=1` keeps the temp root.
import { repositoryRoot } from "./e2e/boot.mjs";
import { captureProvenance, requireRunnableTree } from "./e2e/taskflow-harness.mjs";
import { runDelegateRunning } from "./e2e/context-lifecycle/delegate-running.mjs";
import { runRestartImmediate } from "./e2e/context-lifecycle/restart-immediate.mjs";
import { runPercentTrigger } from "./e2e/context-lifecycle/percent-trigger.mjs";
import { runAnchoredRebuild } from "./e2e/context-lifecycle/anchored-rebuild.mjs";
import { runQueuedAnchored } from "./e2e/context-lifecycle/queued-anchored.mjs";

const SCENARIO = "E2E-CONTEXT-LIFECYCLE";
const root = repositoryRoot();
const keep = process.env.PI_CONTEXT_LIFECYCLE_KEEP === "1";
const modeArg = process.argv[2] ?? "delegate-running";

const runners = {
  "delegate-running": runDelegateRunning,
  "restart-immediate": runRestartImmediate,
  "percent-trigger": runPercentTrigger,
  "anchored-rebuild": runAnchoredRebuild,
  "queued-anchored": runQueuedAnchored,
};
if (!(modeArg in runners)) {
  throw new Error(`unknown context-lifecycle mode ${JSON.stringify(modeArg)}; expected one of ${Object.keys(runners).join(", ")}`);
}

runners[modeArg]({ keep, modeArg })
  .then((evidence) => {
    const tree = requireRunnableTree();
    console.log(`RESULT ${JSON.stringify({ ...captureProvenance({ scenario: SCENARIO, root, tree, paths: { dataDir: "", profileDir: "", projectDir: "" } }), mode: modeArg, status: "PASS", evidence })}`);
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 5).join(" | ") : String(error);
    console.error(`RESULT ${JSON.stringify({ scenario: SCENARIO, mode: modeArg, status: "FAIL", reason: failure })}`);
    process.exitCode = 1;
  });
