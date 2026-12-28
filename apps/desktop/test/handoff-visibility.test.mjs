import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { createServer } from "vite";
import test from "node:test";

// Handoff visibility: main handoff rows distinct from rebuild rows with a
// lazy exact-identity summary read, live truthful activity frames, and
// child runtime checkpoints anchored at their real through-row. Pure lib
// behavior is bundled with esbuild; rendered rows come from the production
// components through vite SSR.

const root = join(new URL(".", import.meta.url).pathname, "../../..");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

async function loadLib() {
  const temp = await mkdtemp(join(root, "apps/desktop/.handoff-visibility-"));
  try {
    const outfile = join(temp, "lib.mjs");
    await build({
      stdin: {
        contents: [
          `export {`,
          `  mainHandoffOf, isMainHandoffMark, isExactHandoffSummary,`,
          `  parseHandoffActivityStatus, reduceHandoffActivity, pruneHandoffActivities,`,
          `  handoffActivityTriggerSnapshot,`,
          `  mainHandoffActivities, delegateHandoffActivities,`,
          `  delegationHandoffCheckpointOf, runtimeHandoffCheckpoints,`,
          `} from "../src/lib/handoff-visibility.ts";`,
          `export { projectableCompactionMarks } from "../src/lib/context-rebuild.ts";`,
          ``,
        ].join("\n"),
        resolveDir: join(root, "apps/desktop/test"),
        loader: "ts",
      },
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      alias: { "@pi-desktop/shared": join(root, "packages/shared/src") },
      logLevel: "silent",
    });
    return await import(outfile);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const read = (path) => readFile(join(root, path), "utf8");

const mark = (overrides = {}) => ({
  id: "cp1",
  throughMessageId: "m1",
  generation: 2,
  summaryTokens: 10,
  summarized: false,
  strategy: "task_flow",
  rebuildMode: "message_flow",
  mainHandoff: { version: 1, generation: 2 },
  ...overrides,
});

test("mainHandoff identity: only validated effective task_flow marks qualify", async () => {
  const lib = await loadLib();
  assert.equal(lib.isMainHandoffMark(mark()), true);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: undefined })), false, "ordinary message_flow rebuild is not a handoff");
  assert.equal(lib.isMainHandoffMark(mark({ strategy: "summary" })), false);
  assert.equal(lib.isMainHandoffMark(mark({ strategy: "context_restore" })), false, "undo restore never relabels");
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 2, generation: 2 } })), false);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: 0 } })), false);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: 1.5 } })), false);
  assert.equal(lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: "2" } })), false);
  assert.equal(
    lib.isMainHandoffMark(mark({ mainHandoff: { version: 1, generation: 2, text: "  " } })),
    false,
    "blank legacy text is a malformed record",
  );
  assert.deepEqual(lib.mainHandoffOf({ mainHandoff: { version: 1, generation: 3 } }), { version: 1, generation: 3 });
});

test("projectableCompactionMarks: active line only, undo drops, later rebuild supersedes", async () => {
  const lib = await loadLib();
  const main = mark({ id: "main1" });
  const restore = { ...mark({ id: "r1", mainHandoff: undefined }), strategy: "context_restore" };
  const manual = mark({ id: "man1", mainHandoff: undefined, rebuildMode: "hybrid" });
  assert.deepEqual(lib.projectableCompactionMarks([main]).map((m) => m.id), ["main1"]);
  assert.deepEqual(lib.projectableCompactionMarks([main, restore]), [], "undo ends the handoff line");
  assert.deepEqual(
    lib.projectableCompactionMarks([main, manual]).map((m) => m.id),
    ["man1"],
    "a later manual rebuild supersedes the handoff row",
  );
  assert.deepEqual(
    lib.projectableCompactionMarks([manual, main]).map((m) => m.id),
    ["main1"],
    "a later main handoff supersedes the manual rebuild",
  );
});

test("activity frames validate whole and reduce first-terminal-wins", async () => {
  const lib = await loadLib();
  const base = {
    operationId: "op1", owner: "main", phase: "generating", generation: 2,
    attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
  };
  assert.deepEqual(lib.parseHandoffActivityStatus(base), base);
  assert.equal(lib.parseHandoffActivityStatus({ ...base, attempt: 4 }), undefined, "attempt beyond budget");
  assert.equal(lib.parseHandoffActivityStatus({ ...base, generation: 0 }), undefined);
  assert.equal(lib.parseHandoffActivityStatus({ ...base, continued: true }), undefined, "non-terminal never continued");
  assert.equal(
    lib.parseHandoffActivityStatus({ ...base, phase: "completed", continued: true }),
    undefined,
    "completed without installed disposition is malformed",
  );
  assert.equal(
    lib.parseHandoffActivityStatus({ ...base, phase: "completed", continued: false, disposition: "installed", endedAt: 2000 }),
    undefined,
    "completed must be continued+installed",
  );
  const completed = { ...base, phase: "completed", continued: true, disposition: "installed", endedAt: 2500 };
  assert.deepEqual(lib.parseHandoffActivityStatus(completed), completed);

  let ops = lib.reduceHandoffActivity(undefined, { status: base });
  ops = lib.reduceHandoffActivity(ops, { status: { ...base, phase: "retrying", attempt: 2 } });
  assert.equal(ops.op1.status.attempt, 2);
  ops = lib.reduceHandoffActivity(ops, { status: completed });
  assert.equal(ops.op1.status.phase, "completed");
  const afterTerminal = lib.reduceHandoffActivity(ops, {
    status: { ...base, phase: "cancelled", continued: false, disposition: "cancelled", endedAt: 3000 },
  });
  assert.equal(afterTerminal, ops, "second terminal ignored: first terminal wins");
  const staleFrame = lib.reduceHandoffActivity(ops, { status: { ...base, startedAt: 500 } });
  assert.equal(staleFrame, ops, "post-terminal frame ignored");

  const withDelegate = lib.reduceHandoffActivity(ops, {
    status: { ...base, operationId: "op2", owner: "delegate" },
    parentToolCallId: "call-9",
  });
  assert.deepEqual(lib.mainHandoffActivities(withDelegate).map((e) => e.status.operationId), ["op1"]);
  assert.deepEqual(
    lib.delegateHandoffActivities(withDelegate, new Set(["call-9"])).map((e) => e.status.operationId),
    ["op2"],
  );
  assert.deepEqual(lib.delegateHandoffActivities(withDelegate, new Set(["other"])), []);
});

test("trigger snapshot: optional fields validate whole, retry consistency is frozen", async () => {
  const lib = await loadLib();
  const base = {
    operationId: "opT", owner: "main", phase: "generating", generation: 2,
    attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
  };
  const snapshot = { thresholdTokens: 180000, estimatedContextTokens: 200000, latestMeasuredContextTokens: 24000 };
  // Old producer frames (no snapshot fields) still validate unchanged.
  assert.deepEqual(lib.parseHandoffActivityStatus(base), base);
  assert.deepEqual(lib.parseHandoffActivityStatus({ ...base, ...snapshot }), { ...base, ...snapshot });
  // Each field is independently omittable.
  assert.deepEqual(
    lib.parseHandoffActivityStatus({ ...base, estimatedContextTokens: 0 }),
    { ...base, estimatedContextTokens: 0 },
  );
  assert.deepEqual(lib.handoffActivityTriggerSnapshot(base), undefined);
  assert.deepEqual(lib.handoffActivityTriggerSnapshot({ ...base, ...snapshot }), snapshot);
  // Untrusted snapshot values reject the whole frame.
  for (const bad of [
    { thresholdTokens: 0 }, { thresholdTokens: -1 }, { thresholdTokens: 1.5 },
    { thresholdTokens: "180000" }, { thresholdTokens: Number.NaN },
    { estimatedContextTokens: -1 }, { estimatedContextTokens: Infinity },
    { latestMeasuredContextTokens: 0 }, { latestMeasuredContextTokens: null },
  ]) {
    assert.equal(lib.parseHandoffActivityStatus({ ...base, ...bad }), undefined, JSON.stringify(bad));
    assert.equal(lib.handoffActivityTriggerSnapshot({ ...base, ...snapshot, ...bad }), undefined);
  }
  // Retries carry the identical snapshot; a disagreeing retry is ignored whole.
  let trigOps = lib.reduceHandoffActivity(undefined, { status: { ...base, ...snapshot } });
  const retrySame = lib.reduceHandoffActivity(trigOps, { status: { ...base, phase: "retrying", attempt: 2, ...snapshot } });
  assert.equal(retrySame.opT.status.attempt, 2);
  assert.equal(retrySame.opT.status.thresholdTokens, 180000);
  const retryDisagree = lib.reduceHandoffActivity(retrySame, {
    status: { ...base, phase: "retrying", attempt: 3, ...snapshot, estimatedContextTokens: 999 },
  });
  assert.equal(retryDisagree, retrySame, "snapshot disagreement cannot splice onto the operation");
  // An older-producer retry that omits the snapshot keeps the stated one.
  const retryOmits = lib.reduceHandoffActivity(retrySame, { status: { ...base, phase: "retrying", attempt: 3 } });
  assert.equal(retryOmits.opT.status.attempt, 3);
  assert.equal(retryOmits.opT.status.latestMeasuredContextTokens, 24000);
  // The terminal frame with the same snapshot settles; a later disagreeing terminal is ignored.
  const done = lib.reduceHandoffActivity(retryOmits, {
    status: { ...base, phase: "completed", continued: true, disposition: "installed", endedAt: 5000, ...snapshot },
  });
  assert.equal(done.opT.status.phase, "completed");
  assert.equal(done.opT.status.estimatedContextTokens, 200000);
  // Regression: a terminal frame with the same identity but disagreeing
  // snapshot values must still settle (never dropped over its numbers),
  // retaining the snapshot the operation first stated.
  const termBase = { ...base, operationId: "opT2" };
  let termOps = lib.reduceHandoffActivity(undefined, { status: { ...termBase, ...snapshot } });
  const settled = lib.reduceHandoffActivity(termOps, {
    status: {
      ...termBase, phase: "completed", continued: true, disposition: "installed", endedAt: 6000,
      thresholdTokens: 999, estimatedContextTokens: 12345, latestMeasuredContextTokens: 7,
    },
  });
  assert.equal(settled.opT2.status.phase, "completed", "terminal settles despite snapshot disagreement");
  assert.equal(settled.opT2.status.disposition, "installed");
  assert.equal(settled.opT2.status.endedAt, 6000);
  assert.equal(settled.opT2.status.thresholdTokens, 180000, "first-stated snapshot retained");
  assert.equal(settled.opT2.status.estimatedContextTokens, 200000);
  assert.equal(settled.opT2.status.latestMeasuredContextTokens, 24000);
  const afterSettled = lib.reduceHandoffActivity(settled, {
    status: { ...termBase, phase: "cancelled", continued: false, disposition: "cancelled", endedAt: 7000, ...snapshot },
  });
  assert.equal(afterSettled, settled, "first terminal still wins after a disagreeing settle");
  // Same for a failed terminal carrying different values.
  let failOps = lib.reduceHandoffActivity(undefined, { status: { ...termBase, operationId: "opT3", ...snapshot } });
  const failed = lib.reduceHandoffActivity(failOps, {
    status: {
      ...termBase, operationId: "opT3", phase: "failed", continued: false,
      disposition: "failed", endedAt: 6500, errorCode: "summary-failed", estimatedContextTokens: 1,
    },
  });
  assert.equal(failed.opT3.status.phase, "failed", "failed terminal settles despite disagreement");
  assert.equal(failed.opT3.status.estimatedContextTokens, 200000, "failed settle retains first snapshot");
});
test("summary result must exactly match the requested identity", async () => {
  const lib = await loadLib();
  const req = { checkpointId: "cp1", generation: 2, throughMessageId: "m1" };
  assert.equal(lib.isExactHandoffSummary({ ...req, text: "Body" }, req), true);
  assert.equal(lib.isExactHandoffSummary(null, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, generation: 3, text: "Body" }, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, checkpointId: "x", text: "Body" }, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, throughMessageId: "x", text: "Body" }, req), false);
  assert.equal(lib.isExactHandoffSummary({ ...req, text: "  " }, req), false);
});

function checkpoint(overrides = {}) {
  return {
    version: 1,
    delegateSessionId: "chain-1",
    delegationId: "d1",
    sourceToolCallId: "call-1",
    agentName: "explorer",
    generation: 1,
    throughRowId: "row-2",
    summary: "**Done** the thing.\n\n- next step",
    originalTask: "Do it",
    directives: [],
    installedAt: "2026-10-13T00:00:00.000Z",
    ...overrides,
  };
}
const taskRow = (cp, extra = {}) => ({
  id: "task-1", role: "tool", content: "", createdAt: "2026-10-13T00:00:00.000Z", status: "complete",
  toolName: "Task", toolCallId: "call-1", toolStatus: "success",
  toolResult: { content: [{ type: "text", text: "ok" }], details: { delegationId: "d1", handoffCheckpoint: cp } },
  ...extra,
});

test("child checkpoint extraction validates delegation/source and dedupes", async () => {
  const lib = await loadLib();
  assert.equal(lib.delegationHandoffCheckpointOf(taskRow(checkpoint()))?.generation, 1);
  assert.equal(
    lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ delegationId: "other" }))),
    undefined,
    "another delegation's record renders nothing",
  );
  assert.equal(
    lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ sourceToolCallId: "nope" }))),
    undefined,
    "source mismatch renders nothing",
  );
  assert.equal(lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ summary: " " }))), undefined);
  assert.equal(lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ version: 2 }))), undefined);
  assert.equal(
    lib.delegationHandoffCheckpointOf(taskRow(checkpoint({ generation: 0 }))),
    undefined,
  );
  const rows = [taskRow(checkpoint()), taskRow(checkpoint())];
  assert.equal(lib.runtimeHandoffCheckpoints(rows).length, 1, "same Task yields only its latest record, deduped");
});

async function setup() {
  const vite = await createServer({
    root: join(root, "apps/desktop"), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: flattenCatalog(catalogs.en) } },
    interpolation: { escapeValue: false },
  });
  const fast = (path) => vite.ssrLoadModule(path);
  const mods = {
    Main: await fast("/src/features/chat/transcript/MainHandoffCheckpointRow.tsx"),
    Activity: await fast("/src/features/chat/transcript/HandoffActivity.tsx"),
    Md: await fast("/src/features/chat/transcript/HandoffSummaryMarkdown.tsx"),
    Body: await fast("/src/features/chat/transcript/HandoffSummaryBody.tsx"),
    Child: await fast("/src/features/chat/transcript/SubagentHandoffCheckpoint.tsx"),
    Tab: await fast("/src/components/workpanel/SubagentTranscriptTab.tsx"),
    slots: await fast("/src/plugins/renderer-slots/use-slots.tsx"),
    store: await fast("/src/stores/app-store.ts"),
  };
  const withProviders = (node) => createElement(
    I18nextProvider, { i18n },
    createElement(mods.slots.SlotSessionProvider, { sessionId: "s1" }, node),
  );
  const render = (node) => renderToStaticMarkup(withProviders(node));
  return { vite, mods, render };
}

test("main handoff row SSR: collapsed, identity attrs, no summary, no fetch trigger in markup", async () => {
  const { vite, mods, render } = await setup();
  try {
    let calls = 0;
    const loader = async () => { calls += 1; return null; };
    const html = render(createElement(mods.Main.MainHandoffCheckpointRow, {
      mark: mark(), sessionId: "s1", loadSummary: loader,
    }));
    assert.match(html, /data-testid="main-handoff-checkpoint"/);
    assert.match(html, /data-testid="handoff-summary-toggle"[^>]*aria-expanded="false"/);
    assert.match(html, /data-checkpoint-id="cp1"/);
    assert.match(html, /data-generation="2"/);
    assert.match(html, /data-through-message-id="m1"/);
    assert.match(html, /Context handoff · #2/);
    assert.doesNotMatch(html, /message flow/i, "main handoff never says message flow");
    assert.doesNotMatch(html, /handoff-summary-body/, "collapsed: no body rendered");
    assert.equal(calls, 0, "no fetch while collapsed");

    const withSavings = render(createElement(mods.Main.MainHandoffCheckpointRow, {
      mark: mark({
        contextUsage: { version: 1, measurement: "estimate", beforeTokens: 1000, afterTokens: 400 },
      }),
      sessionId: "s1", loadSummary: loader,
    }));
    assert.match(withSavings, /Context handoff · #2 · ~60% smaller/);
    const noGain = render(createElement(mods.Main.MainHandoffCheckpointRow, {
      mark: mark({
        contextUsage: { version: 1, measurement: "estimate", beforeTokens: 400, afterTokens: 900 },
      }),
      sessionId: "s1", loadSummary: loader,
    }));
    assert.doesNotMatch(noGain, /smaller/, "no savings invented when estimate did not improve");
  } finally { await vite.close(); }
});

test("restricted markdown: hostile HTML/resources/links are inert, GFM renders", async () => {
  const { vite, mods, render } = await setup();
  try {
    const hostile = [
      "**Bold** and [click](javascript:alert(1)) and [file](/etc/passwd)",
      "![remote](https://evil.example/x.png)",
      '<img src="x" onerror="alert(1)">',
      "<script>alert(1)</script>",
      "`code`",
    ].join("\n\n");
    const html = render(createElement(mods.Md.HandoffSummaryMarkdown, { text: hostile }));
    assert.match(html, /<strong>Bold<\/strong>/);
    assert.match(html, /<code>code<\/code>/);
    assert.doesNotMatch(html, /node=/, "F3: hast node prop never spreads onto the DOM");
    assert.doesNotMatch(html, /<code class=/, "F3: dropped code props stay dropped");
    assert.doesNotMatch(html, /<script/, "no script element");
    assert.doesNotMatch(html, /<img/, "no image load");
    assert.doesNotMatch(html, /href=/, "no href survives");
    assert.doesNotMatch(html, /onerror/, "no handler survives");
    assert.doesNotMatch(html, /javascript:/);
    assert.ok(html.includes("click"), "link text stays as inert text");

    const body = render(createElement(mods.Body.HandoffSummaryBody, { text: "**Hi**" }));
    assert.match(body, /data-testid="handoff-summary-body"/);
    assert.match(body, /data-testid="handoff-summary-copy"/);
    assert.match(body, /Handoff summary/);
  } finally { await vite.close(); }
});

test("activity rows state generation/attempt/elapsed and truthful terminals", async () => {
  const { vite, mods, render } = await setup();
  try {
    const retrying = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op1", owner: "main", phase: "retrying", generation: 2,
          attempt: 2, maxAttempts: 3, startedAt: 1000, continued: false,
        },
      },
      now: 61000,
    }));
    assert.match(retrying, /data-testid="handoff-activity"/);
    assert.match(retrying, /data-phase="retrying"/);
    assert.match(retrying, /data-generation="2"/);
    assert.match(retrying, /data-attempt="2"/);
    assert.match(retrying, /data-max-attempts="3"/);
    assert.match(retrying, /data-elapsed-ms="60000"/);
    assert.match(retrying, /attempt 2\/3/);

    const failed = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op2", owner: "main", phase: "failed", generation: 2,
          attempt: 3, maxAttempts: 3, startedAt: 1000, continued: false,
          disposition: "failed", endedAt: 4000, errorCode: "summary-failed",
        },
      },
      now: 999999,
    }));
    assert.match(failed, /data-outcome="failed"/);
    assert.match(failed, /summary-failed/, "category code only");
    assert.match(failed, /original context kept/);
    assert.doesNotMatch(failed, /continuing automatically/, "failure never claims continuation");

    const completed = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op3", owner: "delegate", phase: "completed", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 0, continued: true,
          disposition: "installed", endedAt: 2000,
        },
        parentToolCallId: "call-1",
      },
      now: 999999,
    }));
    assert.match(completed, /data-outcome="installed"/);
    assert.match(completed, /continuing automatically/);
    // Trigger snapshot: all three figures render precisely labelled, as
    // data attributes and as the second snapshot line.
    const withSnapshot = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op4", owner: "main", phase: "retrying", generation: 2,
          attempt: 2, maxAttempts: 3, startedAt: 1000, continued: false,
          thresholdTokens: 180000, estimatedContextTokens: 200000, latestMeasuredContextTokens: 24000,
        },
      },
      now: 61000,
    }));
    assert.match(withSnapshot, /data-threshold-tokens="180000"/);
    assert.match(withSnapshot, /data-estimated-context-tokens="200000"/);
    assert.match(withSnapshot, /data-latest-measured-context-tokens="24000"/);
    assert.match(withSnapshot, /data-testid="handoff-activity-trigger"/);
    assert.match(withSnapshot, /trigger threshold 180K/);
    assert.match(withSnapshot, /estimated request context 200K/);
    assert.match(withSnapshot, /latest measured 24K/);
    // Partial snapshot (delegate non-token trigger / unanchored estimate):
    // only the stated figure renders.
    const partial = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op5", owner: "delegate", phase: "generating", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
          estimatedContextTokens: 5000,
        },
        parentToolCallId: "call-1",
      },
      now: 2000,
    }));
    assert.match(partial, /estimated request context 5K/);
    assert.doesNotMatch(partial, /trigger threshold|latest measured/, "omitted fields state nothing");
    // Old producer frame: no snapshot line, no snapshot attributes.
    assert.doesNotMatch(retrying, /handoff-activity-trigger|data-threshold-tokens/, "legacy frame renders no snapshot");
    // Untrusted snapshot values never render, even bypassing the parser.
    const hostile = render(createElement(mods.Activity.HandoffActivityRow, {
      stored: {
        status: {
          operationId: "op6", owner: "main", phase: "generating", generation: 1,
          attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false,
          thresholdTokens: -5, estimatedContextTokens: 1.5, latestMeasuredContextTokens: "x",
        },
      },
      now: 2000,
    }));
    assert.doesNotMatch(hostile, /handoff-activity-trigger|data-threshold-tokens|NaN/, "untrusted figures render nothing");
  } finally { await vite.close(); }
});

test("real runtime child checkpoint anchors in the delegate tab and numbers with legacy", async () => {
  const { vite, mods, render } = await setup();
  try {
    const AT = "2026-10-13T00:00:00.000Z";
    const msg = (id, role, content = "", extra = {}) => ({
      id, role, content, createdAt: AT, status: "complete", ...extra,
    });
    const withCp = taskRow(checkpoint());
    const legacy = msg("h1", "tool", "", {
      parentToolCallId: "call-1", agentName: "explorer", toolName: "SubagentHandoff",
      toolCallId: "c1", toolStatus: "success", toolArgs: { handoff: "legacy text" },
      toolResult: { content: [{ type: "text", text: "ok" }], details: { accepted: true } },
    });
    const childLink = { parentToolCallId: "call-1", agentName: "explorer" };
    const anchor = msg("row-2", "assistant", "absorbed reply", childLink);
    const after = msg("row-3", "assistant", "later reply", childLink);
    Object.assign(mods.store.useAppStore.getInitialState(), {
      activeSessionId: "s1",
      sessions: [{ id: "s1", source: "local", title: "fixture" }],
      messages: [withCp, legacy, anchor, after],
      agentStatuses: { s1: { currentTurnId: "turn-parent" } },
      runningSessions: { s1: true },
      settings: { enterToSend: true },
      handoffActivities: {},
    });
    const html = render(createElement(mods.Tab.SubagentTranscriptTab, { delegationId: "d1" }));
    assert.match(html, /data-testid="subagent-handoff-checkpoint"/, "runtime child row rendered");
    assert.match(html, /data-through-row-id="row-2"/);
    assert.match(html, /data-delegation-id="d1"/);
    assert.match(html, /data-generation="1"/);
    assert.match(html, /data-testid="handoff-summary-toggle"/);
    assert.doesNotMatch(html, /Done<\/strong>|the thing/, "collapsed runtime row previews no summary text");
    // Anchor order: runtime row appears after row-2's content, before row-3.
    const anchorAt = html.indexOf("absorbed reply");
    const runtimeAt = html.indexOf('data-testid="subagent-handoff-checkpoint"');
    const afterAt = html.indexOf("later reply");
    assert.ok(anchorAt !== -1 && runtimeAt > anchorAt && (afterAt === -1 || runtimeAt < afterAt),
      "runtime row anchored immediately after its through-row");
    // Legacy numbering still present alongside.
    assert.match(html, /Context handoff/);
    // Scoped-history restart regression: the auxiliary checkpoint row must
    // NOT duplicate the anchor row's data-message-id (hydration uniqueness,
    // deep links, search focus all key on it). Every data-message-id in
    // the rendered Tab is unique, row-2 appears exactly once (the real
    // anchor row), and the checkpoint carries its anchor only via
    // data-through-row-id under its own testid.
    const messageIds = [...html.matchAll(/data-message-id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(messageIds).size, messageIds.length,
      `all data-message-id values unique, saw ${JSON.stringify(messageIds)}`);
    assert.equal(messageIds.filter((id) => id === "row-2").length, 1,
      "anchor row-2 owns its data-message-id exactly once");
    const checkpointTag = html.match(/<[^>]*data-testid="subagent-handoff-checkpoint"[^>]*>/)?.[0] ?? "";
    assert.ok(checkpointTag, "checkpoint opening tag found");
    assert.doesNotMatch(checkpointTag, /data-message-id=/, "auxiliary checkpoint row fabricates no message id");
    assert.match(checkpointTag, /data-through-row-id="row-2"/, "anchor referenced via through-row-id only");
  } finally { await vite.close(); }
});

test("lazy-fetch lifecycle is token-cancelled on collapse (source contract)", async () => {
  const src = await read("apps/desktop/src/features/chat/transcript/MainHandoffCheckpointRow.tsx");
  assert.match(src, /requestTokenRef\.current \+= 1/, "collapse/unmount bumps the request token");
  assert.match(src, /requestTokenRef\.current !== token/, "late responses are discarded");
  assert.match(src, /cacheRef/, "loaded text cached so reopen is non-empty");
  assert.match(src, /getHandoffSummary/, "narrow IPC via api.getHandoffSummary");
  const api = await read("apps/desktop/src/lib/api.ts");
  assert.match(api, /sessionGetHandoffSummary/);
  const events = await read("apps/desktop/src/stores/slices/events-slice.ts");
  assert.match(events, /handoff_activity/);
  assert.match(events, /parseHandoffActivityStatus/);
});

test("F4: activity pruning is scoped to the envelope run, terminals retained at end", async () => {
  const lib = await loadLib();
  const base = { generation: 1, attempt: 1, maxAttempts: 3, startedAt: 1000, continued: false };
  const ops = {
    mainLive: { status: { ...base, operationId: "mainLive", owner: "main", phase: "generating" } },
    mainDone: { status: { ...base, operationId: "mainDone", owner: "main", phase: "completed", continued: true, disposition: "installed", endedAt: 2000 } },
    childA: { status: { ...base, operationId: "childA", owner: "delegate", phase: "generating" }, parentToolCallId: "callA" },
    childB: { status: { ...base, operationId: "childB", owner: "delegate", phase: "retrying" }, parentToolCallId: "callB" },
  };
  // A delegate's lifecycle end drops only its own non-terminal.
  const afterChildAEnd = lib.pruneHandoffActivities(ops, { parentToolCallId: "callA" }, "end");
  assert.deepEqual(Object.keys(afterChildAEnd).sort(), ["childB", "mainDone", "mainLive"]);
  // A main run's start clears only main scope (incl. its terminal), never delegates.
  const afterMainStart = lib.pruneHandoffActivities(ops, {}, "start");
  assert.deepEqual(Object.keys(afterMainStart).sort(), ["childA", "childB"]);
  // A main run's end retains its terminal for accurate display, drops live only.
  const afterMainEnd = lib.pruneHandoffActivities(ops, {}, "end");
  assert.deepEqual(Object.keys(afterMainEnd).sort(), ["childA", "childB", "mainDone"]);
  // R2: a new main run (new turnId) clears the previous run's main terminal.
  const oldTurn = {
    mainOld: { status: { ...base, operationId: "mainOld", owner: "main", phase: "failed", disposition: "failed", endedAt: 2000 }, turnId: "turn-1" },
    childKeep: { status: { ...base, operationId: "childKeep", owner: "delegate", phase: "generating" }, parentToolCallId: "callB", turnId: "turn-1" },
  };
  assert.deepEqual(Object.keys(lib.pruneHandoffActivities(oldTurn, { turnId: "turn-2" }, "start")), ["childKeep"],
    "new main turn clears prior main terminal, delegate untouched");
  // Unscoped/no-op prune returns the same record.
  assert.equal(lib.pruneHandoffActivities(ops, { parentToolCallId: "missing" }, "end"), ops);
  const events = await read("apps/desktop/src/stores/slices/events-slice.ts");
  assert.match(events, /pruneHandoffActivities\(/, "F4: events slice prunes scoped, not whole-session");
  assert.doesNotMatch(events, /withoutRecordKey\(\s*state\.handoffActivities/, "F4: no whole-session wipe remains");
});

test("F2/F5/F6 source contracts: keyed identity state, exact parent attribution, measured runtime rows", async () => {
  const main = await read("apps/desktop/src/features/chat/transcript/MainHandoffCheckpointRow.tsx");
  assert.match(main, /record\.identityKey === identityKey/, "F2: state projected only for current identity");
  assert.match(main, /state\.kind === "idle"\) load\(\)/, "F2: identity change while open reloads via idle");
  const tab = await read("apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx");
  assert.match(tab, /chainIds\.has\(ownerId\)/, "F5: only this chain's Task calls are delegate parents");
  assert.doesNotMatch(tab, /parents\.add\(message\.toolCallId\)\);\s*\n\s*\}\s*\n\s*return delegateHandoffActivities\(sessionHandoffActivities, parents\);\s*\n\s*\}, \[sessionHandoffActivities, messages, history\.liveActivity\]\);/, "F5: all-toolCalls parent collection removed");
  const rows = await read("apps/desktop/src/features/chat/transcript/SubagentTranscriptRows.tsx");
  assert.match(rows, /<MeasuredRow[^>]*rowKey=\{`runtime-handoff:\$\{view\.key\}`\}/, "F6: runtime rows measured like other units");
});

/**
 * R1 interactive lifecycle in a real (hidden, isolated) Electron renderer:
 * expand -> pending -> collapse -> reopen -> second response renders, plus
 * identity change while open. The loader is a deferred stub at the IPC
 * boundary, settled by the probe on a schedule, so pending/collapse/reopen
 * ordering is exact. Modeled on subagent-handoff-checkpoint.test.mjs.
 */
test("main handoff summary: expand-pending-collapse-reopen and identity-change-while-open (Electron DOM)", async (t) => {
  const electronBinary = join(
    root, "apps/desktop/node_modules/electron/dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (!existsSync(electronBinary)) { t.skip("Electron binary not installed"); return; }
  if (process.platform === "linux" && !process.env.DISPLAY) { t.skip("Electron requires a display"); return; }
  const desktopRoot = join(root, "apps/desktop");
  const temp = await mkdtemp(join(tmpdir(), "pi-main-handoff-"));
  try {
    const entry = join(temp, "probe.tsx");
    await writeFile(entry, `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { TranscriptDisclosureProvider } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/disclosure.tsx"))};
import { MainHandoffCheckpointRow } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/MainHandoffCheckpointRow.tsx"))};
const marks = {
  a: { id: "cpA", throughMessageId: "mA", generation: 1, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 1 } },
  b: { id: "cpB", throughMessageId: "mB", generation: 3, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 3 } },
};
window.__pending = [];
window.__calls = [];
const loader = (request) => {
  window.__calls.push({ ...request });
  return new Promise((resolve) => { window.__pending.push({ request, resolve }); });
};
window.__settleNext = (text) => {
  const next = window.__pending.shift();
  if (!next) return false;
  next.resolve(text === null ? null : { checkpointId: next.request.checkpointId, generation: next.request.generation, throughMessageId: next.request.throughMessageId, text });
  return true;
};
let setMark = null;
function Harness() {
  const [markId, setMarkId] = window.__useStateMark();
  setMark = setMarkId;
  return createElement(MainHandoffCheckpointRow, { mark: marks[markId], sessionId: "s1", loadSummary: loader });
}
import { useState } from "react";
window.__useStateMark = () => useState("a");
window.__swapMark = (id) => { flushSync(() => { setMark(id); }); };
const rootNode = createRoot(document.getElementById("root"));
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } }).then(() => {
  rootNode.render(createElement(I18nextProvider, { i18n },
    createElement(TranscriptDisclosureProvider, null, createElement(Harness))));
});
`, );
    await build({
      entryPoints: [entry], outfile: join(temp, "renderer.js"), bundle: true,
      platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        react: join(desktopRoot, "node_modules/react"),
        "react-dom": join(desktopRoot, "node_modules/react-dom"),
        i18next: join(desktopRoot, "node_modules/i18next"),
        "react-i18next": join(desktopRoot, "node_modules/react-i18next"),
      },
      nodePaths: [join(desktopRoot, "node_modules")],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const READ = ${JSON.stringify(`(() => {
  const row = document.querySelector('[data-testid="main-handoff-checkpoint"]');
  const head = row && row.querySelector('[data-testid="handoff-summary-toggle"]');
  const body = row && row.querySelector('[data-testid="handoff-summary-body"]');
  return {
    expanded: head ? head.getAttribute("aria-expanded") : null,
    checkpointId: row ? row.getAttribute("data-checkpoint-id") : null,
    generation: row ? row.getAttribute("data-generation") : null,
    text: body ? body.textContent : (row ? (row.querySelector(".handoff-summary-status")?.textContent ?? null) : null),
    calls: window.__calls ? window.__calls.map((c) => c.checkpointId + ":" + c.generation + ":" + c.throughMessageId) : null,
    pending: window.__pending ? window.__pending.length : null,
  };
})()`)}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => win.webContents.executeJavaScript(READ);
  const click = async () => {
    const pt = await win.webContents.executeJavaScript('(() => { const r = document.querySelector(\".transcript-handoff-head\").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()');
    win.webContents.sendInputEvent({ type: "mouseMove", x: pt.x, y: pt.y });
    win.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await pause(250);
  };
  const settle = async (text) => { await win.webContents.executeJavaScript("window.__settleNext(" + JSON.stringify(text) + ")"); await pause(250); };
  const swap = async (id) => { await win.webContents.executeJavaScript("window.__swapMark(" + JSON.stringify(id) + ")"); await pause(300); };
  const steps = {};
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (let i = 0; i < 100 && !(await read().catch(() => null))?.checkpointId; i++) await pause(50);
    steps.mounted = await read();
    await click(); steps.expandedPending = await read();
    await click(); steps.collapsedPending = await read();
    await settle("STALE-FIRST-RESPONSE"); steps.staleSettledWhileCollapsed = await read();
    await click(); steps.reopenedPending = await read();
    await settle("SECOND-RESPONSE-BODY"); steps.reopenedLoaded = await read();
    await swap("b"); steps.identitySwappedCollapsed = await read();
    await click(); steps.identitySwappedPending = await read();
    await settle("IDENTITY-B-BODY"); steps.identityLoaded = await read();
    console.log("MAIN_HANDOFF_PROBE " + JSON.stringify({ ok: true, steps }));
    app.quit();
  } catch (error) {
    console.error("MAIN_HANDOFF_PROBE " + JSON.stringify({ ok: false, error: error && error.stack || String(error), steps }));
    app.exit(1);
  }
});
`);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; }); child.stderr.on("data", (d) => { output += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    const line = output.split(/\r?\n/).find((e) => e.startsWith("MAIN_HANDOFF_PROBE "));
    assert(line, `no probe result (exit=${code}): ${output.slice(-3000)}`);
    const result = JSON.parse(line.slice("MAIN_HANDOFF_PROBE ".length));
    assert.equal(code, 0, output.slice(-4000));
    assert.equal(result.ok, true);
    const s = result.steps;
    assert.equal(s.mounted.expanded, "false");
    assert.deepEqual(s.mounted.calls, [], "no fetch while collapsed");
    assert.equal(s.expandedPending.expanded, "true");
    assert.match(s.expandedPending.text ?? "", /Loading handoff summary/, "first expand is pending");
    assert.deepEqual(s.expandedPending.calls, ["cpA:1:mA"]);
    assert.equal(s.collapsedPending.expanded, "false");
    // Stale first response lands while collapsed: must paint nothing, cache nothing.
    assert.equal(s.staleSettledWhileCollapsed.expanded, "false");
    assert.equal(s.staleSettledWhileCollapsed.text, null);
    // Reopen (R1): a SECOND exact read starts — not a permanent loading spinner.
    assert.equal(s.reopenedPending.expanded, "true");
    assert.deepEqual(s.reopenedPending.calls, ["cpA:1:mA", "cpA:1:mA"], "reopen refetches after in-flight cancel");
    assert.match(s.reopenedPending.text ?? "", /Loading handoff summary/, "reopen is pending on the second read, not stuck");
    assert.equal(s.reopenedLoaded.expanded, "true");
    assert.match(s.reopenedLoaded.text ?? "", /SECOND-RESPONSE-BODY/, "second response renders non-empty");
    assert.doesNotMatch(s.reopenedLoaded.text ?? "", /STALE-FIRST-RESPONSE/);
    // Identity change: disclosure is scoped per mark id, so the new mark
    // starts collapsed with no stale body; expanding it issues a fresh
    // exact read for the new identity only.
    assert.equal(s.identitySwappedCollapsed.checkpointId, "cpB");
    assert.equal(s.identitySwappedCollapsed.expanded, "false");
    assert.doesNotMatch(s.identitySwappedCollapsed.text ?? "", /SECOND-RESPONSE-BODY/);
    assert.equal(s.identitySwappedPending.checkpointId, "cpB");
    assert.equal(s.identitySwappedPending.generation, "3");
    assert.deepEqual(s.identitySwappedPending.calls, ["cpA:1:mA", "cpA:1:mA", "cpB:3:mB"]);
    assert.doesNotMatch(s.identitySwappedPending.text ?? "", /SECOND-RESPONSE-BODY/, "previous identity body not shown for new mark");
    assert.match(s.identityLoaded.text ?? "", /IDENTITY-B-BODY/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

/**
 * First-open through the ACTUAL api path (no loadSummary injection): the
 * default loader calls api.getHandoffSummary -> window.piDesktop.invoke
 * (the preload boundary stubbed here, returning the production
 * {ok,data} envelope). The invoke is gated deferred so the probe can
 * prove the loading state, then settle and poll for the loaded body —
 * the same wait the E2E fixture now performs — on the very first expand.
 */
test("main handoff first-open resolves through the real api/IPC boundary (Electron DOM)", async (t) => {
  const electronBinary = join(
    root, "apps/desktop/node_modules/electron/dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (!existsSync(electronBinary)) { t.skip("Electron binary not installed"); return; }
  if (process.platform === "linux" && !process.env.DISPLAY) { t.skip("Electron requires a display"); return; }
  const desktopRoot = join(root, "apps/desktop");
  const temp = await mkdtemp(join(tmpdir(), "pi-main-handoff-api-"));
  try {
    const entry = join(temp, "probe.tsx");
    await writeFile(entry, `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { TranscriptDisclosureProvider } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/disclosure.tsx"))};
import { MainHandoffCheckpointRow } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/MainHandoffCheckpointRow.tsx"))};
const mark = { id: "cpReal", throughMessageId: "mReal", generation: 1, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 1 } };
window.__ipcCalls = [];
window.__gate = null;
window.piDesktop = {
  platform: "darwin",
  channels: {},
  on: () => () => {},
  invoke: async (channel, request) => {
    window.__ipcCalls.push({ channel, request });
    await new Promise((resolve) => { window.__gate = resolve; });
    return { ok: true, data: { checkpointId: request.checkpointId, generation: request.generation, throughMessageId: request.throughMessageId, text: "REAL-API-BODY **PC-STRONG**" } };
  },
};
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } }).then(() => {
  createRoot(document.getElementById("root")).render(
    createElement(I18nextProvider, { i18n },
      createElement(TranscriptDisclosureProvider, null,
        createElement(MainHandoffCheckpointRow, { mark, sessionId: "s1" }))));
});
`);
    await build({
      entryPoints: [entry], outfile: join(temp, "renderer.js"), bundle: true,
      platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        react: join(desktopRoot, "node_modules/react"),
        "react-dom": join(desktopRoot, "node_modules/react-dom"),
        i18next: join(desktopRoot, "node_modules/i18next"),
        "react-i18next": join(desktopRoot, "node_modules/react-i18next"),
      },
      nodePaths: [join(desktopRoot, "node_modules")],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const READ = ${JSON.stringify(`(() => {
  const row = document.querySelector('[data-testid="main-handoff-checkpoint"]');
  const head = row && row.querySelector('[data-testid="handoff-summary-toggle"]');
  const body = row && row.querySelector('[data-testid="handoff-summary-body"]');
  const status = row && row.querySelector(".handoff-summary-status");
  return {
    expanded: head ? head.getAttribute("aria-expanded") : null,
    bodyText: body ? body.textContent : null,
    bodyHtml: body ? body.innerHTML : null,
    statusText: status ? status.textContent : null,
    ipcCalls: window.__ipcCalls ? window.__ipcCalls.map((c) => ({ channel: c.channel, checkpointId: c.request && c.request.checkpointId, generation: c.request && c.request.generation, throughMessageId: c.request && c.request.throughMessageId, sessionId: c.request && c.request.sessionId })) : null,
  };
})()`)}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => win.webContents.executeJavaScript(READ);
  const steps = {};
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (let i = 0; i < 100 && !(await read().catch(() => null))?.expanded; i++) await pause(50);
    steps.mounted = await read();
    const pt = await win.webContents.executeJavaScript('(() => { const r = document.querySelector(".transcript-handoff-head").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()');
    win.webContents.sendInputEvent({ type: "mouseMove", x: pt.x, y: pt.y });
    win.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await pause(400);
    steps.firstOpenPending = await read();
    await win.webContents.executeJavaScript("window.__gate && window.__gate(); true");
    // Proper loaded wait (what the patched E2E helper now does): poll for the body.
    for (let i = 0; i < 100; i++) {
      const snap = await read();
      if (snap.bodyText && snap.bodyText.includes("REAL-API-BODY")) { steps.firstOpenLoaded = snap; break; }
      await pause(100);
    }
    steps.firstOpenLoaded ??= await read();
    console.log("MAIN_HANDOFF_API_PROBE " + JSON.stringify({ ok: true, steps }));
    app.quit();
  } catch (error) {
    console.error("MAIN_HANDOFF_API_PROBE " + JSON.stringify({ ok: false, error: error && error.stack || String(error), steps }));
    app.exit(1);
  }
});
`);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; }); child.stderr.on("data", (d) => { output += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    const line = output.split(/\r?\n/).find((e) => e.startsWith("MAIN_HANDOFF_API_PROBE "));
    assert(line, `no probe result (exit=${code}): ${output.slice(-3000)}`);
    const result = JSON.parse(line.slice("MAIN_HANDOFF_API_PROBE ".length));
    assert.equal(code, 0, output.slice(-4000));
    assert.equal(result.ok, true);
    const s = result.steps;
    assert.equal(s.mounted.expanded, "false");
    assert.deepEqual(s.mounted.ipcCalls, [], "no IPC while collapsed");
    assert.equal(s.firstOpenPending.expanded, "true");
    assert.match(s.firstOpenPending.statusText ?? "", /Loading handoff summary/, "first expand shows loading while IPC gated");
    assert.deepEqual(s.firstOpenPending.ipcCalls, [{
      channel: "pi-desktop/session/get-handoff-summary",
      checkpointId: "cpReal", generation: 1, throughMessageId: "mReal", sessionId: "s1",
    }], "first expand issues exactly one real-api IPC with pinned identity");
    assert.match(s.firstOpenLoaded.bodyText ?? "", /REAL-API-BODY/, "first-open resolves to the authored body without a second click");
    assert.match(s.firstOpenLoaded.bodyHtml ?? "", /<strong>PC-STRONG<\/strong>/, "body renders restricted markdown");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

/**
 * Phase-E-shaped reopen: row unmounts while its summary read is pending
 * and remounts (disclosure choice persisted in the provider above it)
 * still open. The remount must issue a fresh exact read and render the
 * body — never an orphaned permanent loading state. Deferred loader at
 * the IPC boundary, settled on schedule by the probe.
 */
test("main handoff summary: unmount-remount while pending re-reads and renders (Electron DOM)", async (t) => {
  const electronBinary = join(
    root, "apps/desktop/node_modules/electron/dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  if (!existsSync(electronBinary)) { t.skip("Electron binary not installed"); return; }
  if (process.platform === "linux" && !process.env.DISPLAY) { t.skip("Electron requires a display"); return; }
  const desktopRoot = join(root, "apps/desktop");
  const temp = await mkdtemp(join(tmpdir(), "pi-main-handoff-remount-"));
  try {
    const entry = join(temp, "probe.tsx");
    await writeFile(entry, `
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { TranscriptDisclosureProvider } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/disclosure.tsx"))};
import { MainHandoffCheckpointRow } from ${JSON.stringify(join(desktopRoot, "src/features/chat/transcript/MainHandoffCheckpointRow.tsx"))};
const mark = { id: "cpHist", throughMessageId: "mHist", generation: 2, summaryTokens: 10, summarized: false, strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 2 } };
window.__pending = [];
window.__calls = [];
const loader = (request) => {
  window.__calls.push(request.checkpointId + ":" + request.generation + ":" + request.throughMessageId);
  return new Promise((resolve) => { window.__pending.push({ request, resolve }); });
};
window.__settleNext = (text) => {
  const next = window.__pending.shift();
  if (!next) return false;
  next.resolve({ checkpointId: next.request.checkpointId, generation: next.request.generation, throughMessageId: next.request.throughMessageId, text });
  return true;
};
let setShow = null;
function Harness() {
  const [show, setShowState] = useState(true);
  setShow = setShowState;
  return show ? createElement(MainHandoffCheckpointRow, { mark, sessionId: "s1", loadSummary: loader }) : null;
}
window.__setShow = (show) => { flushSync(() => { setShow(show); }); };
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } }).then(() => {
  createRoot(document.getElementById("root")).render(
    createElement(I18nextProvider, { i18n },
      createElement(TranscriptDisclosureProvider, null, createElement(Harness))));
});
`);
    await build({
      entryPoints: [entry], outfile: join(temp, "renderer.js"), bundle: true,
      platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        react: join(desktopRoot, "node_modules/react"),
        "react-dom": join(desktopRoot, "node_modules/react-dom"),
        i18next: join(desktopRoot, "node_modules/i18next"),
        "react-i18next": join(desktopRoot, "node_modules/react-i18next"),
      },
      nodePaths: [join(desktopRoot, "node_modules")],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const READ = ${JSON.stringify(`(() => {
  const row = document.querySelector('[data-testid="main-handoff-checkpoint"]');
  const head = row && row.querySelector('[data-testid="handoff-summary-toggle"]');
  const body = row && row.querySelector('[data-testid="handoff-summary-body"]');
  const status = row && row.querySelector(".handoff-summary-status");
  return {
    present: Boolean(row),
    expanded: head ? head.getAttribute("aria-expanded") : null,
    text: body ? body.textContent : (status ? status.textContent : null),
    loaded: Boolean(body),
    calls: window.__calls ? window.__calls.slice() : null,
  };
})()`)}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => win.webContents.executeJavaScript(READ);
  const click = async () => {
    const pt = await win.webContents.executeJavaScript('(() => { const r = document.querySelector(".transcript-handoff-head").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()');
    win.webContents.sendInputEvent({ type: "mouseMove", x: pt.x, y: pt.y });
    win.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await pause(300);
  };
  const steps = {};
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (let i = 0; i < 100 && !(await read().catch(() => null))?.present; i++) await pause(50);
    steps.mounted = await read();
    await click(); steps.expandedPending = await read();
    await win.webContents.executeJavaScript("window.__setShow(false)"); await pause(300);
    steps.unmounted = await read();
    await win.webContents.executeJavaScript("window.__settleNext('STALE-UNMOUNTED')");
    await pause(250);
    await win.webContents.executeJavaScript("window.__setShow(true)"); await pause(400);
    steps.remountedPending = await read();
    await win.webContents.executeJavaScript("window.__settleNext('HISTORICAL-BODY')");
    await pause(400);
    steps.remountedLoaded = await read();
    console.log("MAIN_HANDOFF_REMOUNT_PROBE " + JSON.stringify({ ok: true, steps }));
    app.quit();
  } catch (error) {
    console.error("MAIN_HANDOFF_REMOUNT_PROBE " + JSON.stringify({ ok: false, error: error && error.stack || String(error), steps }));
    app.exit(1);
  }
});
`);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; }); child.stderr.on("data", (d) => { output += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    const line = output.split(/\r?\n/).find((e) => e.startsWith("MAIN_HANDOFF_REMOUNT_PROBE "));
    assert(line, `no probe result (exit=${code}): ${output.slice(-3000)}`);
    const result = JSON.parse(line.slice("MAIN_HANDOFF_REMOUNT_PROBE ".length));
    assert.equal(code, 0, output.slice(-4000));
    assert.equal(result.ok, true);
    const s = result.steps;
    assert.equal(s.expandedPending.expanded, "true");
    assert.deepEqual(s.expandedPending.calls, ["cpHist:2:mHist"]);
    assert.equal(s.unmounted.present, false, "row unmounted while pending");
    assert.equal(s.remountedPending.present, true);
    assert.equal(s.remountedPending.expanded, "true", "persisted disclosure choice reopens the remounted row");
    assert.deepEqual(s.remountedPending.calls, ["cpHist:2:mHist", "cpHist:2:mHist"], "remount issues a fresh exact read, not an orphaned loading state");
    assert.equal(s.remountedLoaded.loaded, true);
    assert.match(s.remountedLoaded.text ?? "", /HISTORICAL-BODY/, "remounted historical row renders its body nonempty");
    assert.doesNotMatch(s.remountedLoaded.text ?? "", /STALE-UNMOUNTED/);
    const src = await read("apps/desktop/src/features/chat/transcript/MainHandoffCheckpointRow.tsx");
    assert.match(src, /loading[\s\S]{0,200}kind: "idle"/, "loading resets to idle on cleanup");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
