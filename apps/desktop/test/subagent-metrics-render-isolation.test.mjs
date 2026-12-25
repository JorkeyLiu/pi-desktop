import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

/*
 * Bounded UI render isolation for the delegation-chain metrics surface,
 * driven through the real mount: the store's registered source revisions
 * feed the real chain-metrics/title/chain-key providers, and each card is
 * the real `ToolRow` task variant exactly as the transcript mounts it.
 *
 * Contract under test:
 * 1. An inert source revision (ordinary root text) must not change the
 *    metrics map identity, any card's figures, or card B's render count.
 * 2. A relevant update to chain A alone (its child's usage report, through
 *    the same source registration entry every store publish uses) must
 *    move A's figures to the canonical index's new fold, while chain B's
 *    metrics *value reference* in the provider map, B's rendered figures
 *    and B's heavy-view execution count all stay exactly as they were (the
 *    view's presentation entry is counted at its module boundary). The map object
 *    itself is new (A changed); B's entry object is the same reference.
 * 3. Language switching re-renders both cards in the new language and
 *    back (isolation must not freeze localized presentation).
 * 4. Appending a `Task(resume …)` segment retargets chain A's fold for
 *    both of its cards (same figures, same chain) while B stays put.
 * 5. Real store actions keep working: A's resumed card stop sends only
 *    its own delegation id, opening B's panel activates B's tab, and
 *    opening the resumed segment's panel marks the whole A chain open
 *    (resume attribution) and B closed.
 * 6. The held canonical index of the first revision still answers for
 *    its own revision at the end (no in-place mutation of canonical
 *    facts while sharing references).
 *
 * On the pre-fix code (2) is RED: the provider folds a locally filtered
 * row list into a fresh map of fresh aggregate objects on every relevant
 * change, so B's entry reference changes and B's card re-renders even
 * though none of B's figures moved. (1), (3)-(6) pin the behavior that
 * must survive the fix.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next, I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { ToolRow } from "../../apps/desktop/src/features/chat/transcript/ToolRow";
import { TranscriptDisclosureProvider } from "../../apps/desktop/src/features/chat/transcript/disclosure";
import { SubagentTitleProvider } from "../../apps/desktop/src/lib/subagent-title-provider";
import { SubagentChainKeyProvider } from "../../apps/desktop/src/lib/subagent-chain-provider";
import { SubagentChainMetricsProvider, useSubagentChainMetrics } from "../../apps/desktop/src/lib/subagent-metrics-provider";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { getSessionMessageSnapshot, registerSessionMessageAppend } from "../../apps/desktop/src/lib/session-transcript-updates";
import { subagentTranscriptIndex } from "../../apps/desktop/src/lib/subagent-index";
import { subagentMetricsLine } from "../../apps/desktop/src/lib/subagent-ui-metrics";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: {
    en: { translation: flattenCatalog(catalogs.en) },
    "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) },
  },
  interpolation: { escapeValue: false } });

const stopCalls = [];
window.piDesktop = {
  platform: "linux",
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === IPC.invoke.agentStopSubagents) {
      stopCalls.push(JSON.parse(JSON.stringify(payload)));
      return { ok: true, data: { pending: [] } };
    }
    return { ok: true, data: {} };
  },
};

const AT = "2026-10-13T00:00:00.000Z";
function taskRow(id, callId, delegationId, { agent = "explorer", description, status, metrics = {}, resume, toolDurationMs = 32_000 } = {}) {
  return { id, role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success", toolDurationMs,
    toolArgs: { agent, task: "long brief that is never a title", ...(description !== undefined ? { description } : {}), ...(resume !== undefined ? { resume } : {}) },
    toolResult: { details: { delegationId, agent, status, ...metrics } } };
}
function childUsageRow(id, callId, usage) {
  return { id, role: "assistant", content: "child reporting", createdAt: AT, parentToolCallId: callId, agentName: "explorer", usage };
}
const rootText = (id, content) => ({ id, role: "assistant", content, createdAt: AT });

// Chain A: running, snapshot counters + spend but no occupancy of its own;
// its first child usage supplies the occupancy. Chain B: settled, its own
// snapshot carries every figure.
const rowA = taskRow("ta1", "call-a", "d-a", {
  description: "Alpha work", status: "running",
  metrics: { turns: 2, toolCalls: 3, usage: { inputTokens: 4000, outputTokens: 1000, totalTokens: 5000, operationId: "op-a1", aggregation: "operation" } },
});
const rowB = taskRow("tb", "call-b", "d-b", {
  agent: "auditor", description: "Beta work", status: "completed",
  metrics: { turns: 1, toolCalls: 2, contextTokens: 12_000, usage: { inputTokens: 2000, outputTokens: 1400, totalTokens: 3400, operationId: "op-b1", aggregation: "operation" } },
});
const usageA1 = childUsageRow("ua1", "call-a", { inputTokens: 15_000, outputTokens: 5000, totalTokens: 20_000 });
const usageA2 = childUsageRow("ua2", "call-a", { inputTokens: 21_000, outputTokens: 5000, totalTokens: 26_000, operationId: "op-a2" });
const rowA2 = taskRow("ta2", "call-a2", "d-a2", {
  description: "Continue the reconciliation", status: "running", resume: "d-a",
  metrics: { turns: 1, toolCalls: 2, contextTokens: 30_000, usage: { inputTokens: 1500, outputTokens: 500, totalTokens: 2000, operationId: "op-a3", aggregation: "operation" } },
});

// --- reference capture: every distinct map / metrics object gets an id ----
const refIds = new WeakMap();
let refSeq = 0;
function refId(value) {
  if (!value || typeof value !== "object") return 0;
  let id = refIds.get(value);
  if (!id) { id = ++refSeq; refIds.set(value, id); }
  return id;
}
const captures = [];
function MetricsCapture() {
  captures.push(useSubagentChainMetrics());
  return null;
}
function serializeMap(map) {
  if (!map) return null;
  const entries = {};
  for (const [key, value] of map) {
    entries[key] = {
      ref: refId(value),
      turns: value.turns,
      toolCalls: value.toolCalls,
      contextTokens: value.contextTokens,
      spend: value.usage?.totalTokens,
      provenance: value.contextProvenance,
      throughput: value.throughput
        ? { tokens: value.throughput.tokens, durationMs: value.throughput.durationMs, samples: value.throughput.samples, basis: value.throughput.basis }
        : undefined,
    };
  }
  return { ref: refId(map), entries };
}

// --- heavy-view execution counting -------------------------------------------
// The view's one unconditional presentation call (subagentMetricsParts)
// is counted at the module boundary by a test-only esbuild wrapper (see the
// build below): every execution of the pure card view calls it exactly once,
// and nothing else in the mounted subtree does. The counter therefore
// measures real view executions per step, which a Profiler around ToolRow
// cannot: it would also count the outer card's cheap subscription render.
window.__subagentMetricsViewCalls = 0;
window.__subagentMetricsViewCallsB = 0;
const viewCalls = () => window.__subagentMetricsViewCalls ?? 0;
const viewCallsB = () => window.__subagentMetricsViewCallsB ?? 0;

function CardMount({ message }) {
  return React.createElement(ToolRow, { message, variant: "task" });
}

function runRoot({ messages }) {
  const cards = messages
    .filter((m) => m.role === "tool" && m.toolName === "Task")
    .map((m) => React.createElement(CardMount, { key: m.id, message: m }));
  return React.createElement(I18nextProvider, { i18n },
    React.createElement(SlotSessionProvider, { sessionId: "s1" },
      React.createElement(SubagentTitleProvider, { messages },
        React.createElement(SubagentChainKeyProvider, { messages },
          React.createElement(SubagentChainMetricsProvider, { messages },
            React.createElement(TranscriptDisclosureProvider, null,
              React.createElement(MetricsCapture, null),
              ...cards))))));
}
function Root() {
  const messages = useAppStore((state) => state.messages);
  return runRoot({ messages });
}

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function settle() { await frame(); await frame(); await new Promise((r) => setTimeout(r, 30)); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }

const cardEl = (messageId) => document.querySelector('[data-message-id="' + messageId + '"]');
const metricsText = (messageId) => cardEl(messageId)?.querySelector(".subagent-task-metrics")?.textContent ?? null;
const canonicalLine = (messages, callId, language) =>
  subagentMetricsLine(subagentTranscriptIndex(messages).metricsByCallId.get(callId), i18n.getFixedT(language), language);

let host = null;
let rootNode = null;
function mount() {
  unmount();
  host = document.createElement("div");
  document.body.append(host);
  rootNode = createRoot(host);
  flushSync(() => rootNode.render(React.createElement(Root)));
}
function unmount() {
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  if (host) { host.remove(); host = null; }
}

window.subagentMetricsIsolationProbe = async () => {
  const steps = {};
  const bounds = {};
  const snapshot = (label) => {
    bounds[label] = captures.length;
    steps[label] = {
      viewCalls: viewCalls(),
      viewCallsB: viewCallsB(),
      captureCount: captures.length,
      textA: metricsText("ta1"),
      textB: metricsText("tb"),
      textA2: metricsText("ta2"),
    };
  };
  const lastMap = (label) => serializeMap(captures[bounds[label] - 1] ?? null);

  let current = [rowA, rowB, usageA1];
  const applyNext = (next) => {
    const registered = registerSessionMessageAppend(current, next);
    flushSync(() => useAppStore.setState({ messages: registered }));
    current = registered;
  };

  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages: current,
    agentStatuses: { s1: { currentTurnId: "turn-parent" } },
    runningSessions: { s1: true },
    isRunning: true,
    settings: { enterToSend: true },
    workPanelTabs: [],
    activeWorkPanelTabId: undefined,
  });
  // The same source registration the store publish path performs, before
  // the first canonical read: one owner for every revision that follows.
  getSessionMessageSnapshot(current);
  const heldMessages = current;
  const heldIndex = subagentTranscriptIndex(heldMessages);
  mount();
  await settle();
  snapshot("mount");
  steps.mountCanonicalA = canonicalLine(current, "call-a", "en");
  steps.mountCanonicalB = canonicalLine(current, "call-b", "en");
  steps.bStopAtMount = Boolean(cardEl("tb")?.querySelector("button.subagent-stop-button"));
  steps.aStopAtMount = Boolean(cardEl("ta1")?.querySelector("button.subagent-stop-button"));

  // 1) Inert revisions: ordinary root text appends through the source entry.
  applyNext([...current, rootText("bg1", "background prose one")]);
  await settle();
  applyNext([...current, rootText("bg2", "background prose two")]);
  await settle();
  snapshot("afterInert");

  // 2) Chain A moves: its child's later usage report (appended through the
  // same registration entry). B's figures do not move.
  applyNext([...current, usageA2]);
  await settle();
  snapshot("afterA");
  steps.afterACanonicalA = canonicalLine(current, "call-a", "en");
  steps.afterAMap = lastMap("afterA");

  // 3) Language switch there and back.
  await i18n.changeLanguage("zh-CN");
  await settle();
  snapshot("afterZh");
  steps.afterZhCanonicalB = canonicalLine(current, "call-b", "zh-CN");
  steps.afterZhCanonicalA = canonicalLine(current, "call-a", "zh-CN");
  await i18n.changeLanguage("en");
  await settle();
  snapshot("afterEnBack");

  // 4) A resume segment joins chain A.
  applyNext([...current, rowA2]);
  await settle();
  snapshot("afterResume");
  steps.afterResumeCanonicalA = canonicalLine(current, "call-a", "en");
  steps.afterResumeMap = lastMap("afterResume");

  // 5a) The resumed card's stop sends only its own delegation id.
  const a2Stop = cardEl("ta2")?.querySelector("button.subagent-stop-button");
  steps.a2StopPresent = Boolean(a2Stop);
  if (a2Stop) { flushSync(() => a2Stop.click()); await settle(); }
  steps.afterStop = [...stopCalls];

  // 5b) Opening B's panel: real store action, B tab active, only B marked.
  flushSync(() => cardEl("tb")?.querySelector("button.subagent-task-card")?.click());
  await settle();
  steps.afterOpenB = {
    activeTabId: useAppStore.getState().activeWorkPanelTabId ?? null,
    tabIds: useAppStore.getState().workPanelTabs.map((t) => t.id),
    bOpen: cardEl("tb")?.classList.contains("is-panel-open") ?? false,
    aOpen: cardEl("ta1")?.classList.contains("is-panel-open") ?? false,
  };

  // 5c) Opening the resumed segment's panel marks the whole A chain open.
  flushSync(() => cardEl("ta2")?.querySelector("button.subagent-task-card")?.click());
  await settle();
  steps.afterOpenA2 = {
    activeTabId: useAppStore.getState().activeWorkPanelTabId ?? null,
    tabIds: useAppStore.getState().workPanelTabs.map((t) => t.id),
    bOpen: cardEl("tb")?.classList.contains("is-panel-open") ?? false,
    aOpen: cardEl("ta1")?.classList.contains("is-panel-open") ?? false,
    a2Open: cardEl("ta2")?.classList.contains("is-panel-open") ?? false,
  };

  // 6) The held first-revision index still answers for its own revision,
  // and the first captured provider map was never mutated in place.
  steps.held = {
    aSpend: heldIndex.metricsByCallId.get("call-a")?.usage?.totalTokens ?? null,
    bTurns: heldIndex.metricsByCallId.get("call-b")?.turns ?? null,
    firstMap: serializeMap(captures[0] ?? null),
  };
  steps.mountMap = lastMap("mount");
  steps.inertMap = lastMap("afterInert");

  unmount();

  const B_EN = "Turns 1 · Tool calls 2 · Context 12K · Spent 3.4K";
  steps.passed =
    steps.mount.textB === B_EN &&
    steps.mount.textA === steps.mountCanonicalA &&
    steps.mount.textB === steps.mountCanonicalB &&
    steps.bStopAtMount === false &&
    steps.aStopAtMount === true &&
    // 1) inert: same map object, zero new view executions, same figures.
    steps.inertMap.ref === steps.mountMap.ref &&
    steps.mount.viewCalls === 2 &&
    steps.afterInert.viewCalls === steps.mount.viewCalls &&
    steps.afterInert.textB === steps.mount.textB &&
    steps.afterInert.textA === steps.mount.textA &&
    // 2) A moves to the new canonical fold; B's entry reference, figures
    // and render count do not.
    steps.afterA.textA === steps.afterACanonicalA &&
    steps.afterA.textA !== steps.mount.textA &&
    steps.afterAMap.ref !== steps.mountMap.ref &&
    steps.afterAMap.entries["call-a"].ref !== steps.mountMap.entries["call-a"].ref &&
    steps.afterAMap.entries["call-b"].ref === steps.mountMap.entries["call-b"].ref &&
    steps.afterA.textB === B_EN &&
    steps.afterA.viewCallsB === steps.afterInert.viewCallsB &&
    steps.afterA.viewCalls >= steps.afterInert.viewCalls + 1 &&
    // 3) language: both cards re-present in the new language, then back.
    steps.afterZh.textB === steps.afterZhCanonicalB &&
    steps.afterZh.textB !== B_EN &&
    steps.afterZh.textA === steps.afterZhCanonicalA &&
    steps.afterEnBack.textB === B_EN &&
    steps.afterEnBack.textA === steps.afterA.textA &&
    steps.afterZh.viewCallsB === steps.afterA.viewCallsB + 1 &&
    steps.afterEnBack.viewCallsB === steps.afterZh.viewCallsB + 1 &&
    // 4) resume: one chain fold for both A cards; B untouched, same ref.
    steps.afterResume.textA === steps.afterResumeCanonicalA &&
    steps.afterResume.textA2 === steps.afterResumeCanonicalA &&
    steps.afterResume.textA !== steps.afterA.textA &&
    steps.afterResume.textB === B_EN &&
    steps.afterResumeMap.entries["call-b"].ref === steps.mountMap.entries["call-b"].ref &&
    steps.afterResume.viewCallsB === steps.afterEnBack.viewCallsB &&
    steps.afterResume.viewCalls >= steps.afterEnBack.viewCalls + 2 &&
    // 5) actions: stop sends only the resumed segment's id; panels mark
    // exactly their chain.
    steps.a2StopPresent === true &&
    JSON.stringify(steps.afterStop) === JSON.stringify([{ sessionId: "s1", delegationIds: ["d-a2"] }]) &&
    steps.afterOpenB.activeTabId === "subagent:d-b" &&
    steps.afterOpenB.bOpen === true &&
    steps.afterOpenB.aOpen === false &&
    steps.afterOpenA2.activeTabId === "subagent:d-a2" &&
    steps.afterOpenA2.aOpen === true &&
    steps.afterOpenA2.a2Open === true &&
    steps.afterOpenA2.bOpen === false &&
    // 6) held canonical facts are immutable across every later revision.
    steps.held.aSpend === 5000 &&
    steps.held.bTurns === 1 &&
    steps.held.firstMap.ref === steps.mountMap.ref &&
    steps.held.firstMap.entries["call-b"].ref === steps.mountMap.entries["call-b"].ref &&
    steps.held.firstMap.entries["call-a"].ref === steps.mountMap.entries["call-a"].ref;
  return steps;
};
`;

const main = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("METRICS_ISOLATION_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.subagentMetricsIsolationProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("an unrelated chain's metrics reference and card survive a sibling update", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-metrics-isolation-"));
  try {
    // Test-only instrumentation at the real module boundary: the card view's
    // presentation entry is wrapped with a counter. The source module is
    // imported by absolute path inside the wrapper, so the counted namespace
    // never re-enters this plugin (its path ends in `.ts`, the filter does
    // not match), and every other export passes through untouched.
    const realUiMetrics = JSON.stringify(join(root, "apps/desktop/src/lib/subagent-ui-metrics.ts"));
    const countViewPlugin = {
      name: "count-subagent-view-executions",
      setup(buildApi) {
        buildApi.onResolve({ filter: /subagent-ui-metrics$/ }, () => ({
          path: "subagent-ui-metrics-counted",
          namespace: "counted-metrics",
        }));
        buildApi.onLoad({ filter: /.*/, namespace: "counted-metrics" }, () => ({
          contents: [
            `export * from ${realUiMetrics};`,
            `import { subagentMetricsParts as countedOriginal } from ${realUiMetrics};`,
            "export function subagentMetricsParts(...args) {",
            "  globalThis.__subagentMetricsViewCalls = (globalThis.__subagentMetricsViewCalls ?? 0) + 1;",
            // Chain B is the settled card: its fold is the one figure set no
            // other fixture chain states, so its executions can be told apart
            // from A's, whose running clock may also tick inside a step.
            "  const m = args[0];",
            "  if (m && m.turns === 1 && m.toolCalls === 2 && m.contextTokens === 12000) {",
            "    globalThis.__subagentMetricsViewCallsB = (globalThis.__subagentMetricsViewCallsB ?? 0) + 1;",
            "  }",
            "  return countedOriginal(...args);",
            "}",
          ].join("\n"),
          loader: "js",
          resolveDir: root,
        }));
      },
    };
    await build({
      plugins: [countViewPlugin],
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"' },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".otf": "empty", ".css": "empty", ".svg": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next/dist/es"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), main);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-12000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("METRICS_ISOLATION_PROBE "));
    assert.ok(line, output.slice(-12000));
    const result = JSON.parse(line.slice("METRICS_ISOLATION_PROBE ".length));
    console.log("METRICS_ISOLATION_COUNTS " + JSON.stringify({
      mount: result.mount?.viewCalls, afterInert: result.afterInert?.viewCalls,
      afterA: result.afterA?.viewCalls, afterZh: result.afterZh?.viewCalls,
      afterEnBack: result.afterEnBack?.viewCalls, afterResume: result.afterResume?.viewCalls,
      b: [result.mount?.viewCallsB, result.afterInert?.viewCallsB, result.afterA?.viewCallsB,
        result.afterZh?.viewCallsB, result.afterEnBack?.viewCallsB, result.afterResume?.viewCallsB],
    }));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    assert.deepEqual(result.afterStop, [{ sessionId: "s1", delegationIds: ["d-a2"] }]);
    assert.equal(result.afterAMap.entries["call-b"].ref, result.mountMap.entries["call-b"].ref);
    assert.notEqual(result.afterAMap.entries["call-a"].ref, result.mountMap.entries["call-a"].ref);
    assert.equal(result.afterOpenB.activeTabId, "subagent:d-b");
    assert.equal(result.afterOpenA2.activeTabId, "subagent:d-a2");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
