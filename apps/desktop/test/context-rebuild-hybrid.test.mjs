import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

// Manual context rebuild is now a single hybrid action: the renderer and the
// Electron main send no projection mode, and the runtime owns the projection.
// These tests pin the Desktop side of that contract behaviorally (the real
// lib/context-rebuild settlement matching, bundled with esbuild) plus the
// transport source contracts the lifecycle tests cannot reach without a
// running host. Legacy task/message checkpoints keep their labels; a hybrid
// checkpoint must never be read back as a false task_flow default.

const root = join(new URL(".", import.meta.url).pathname, "../../..");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

async function loadContextRebuild() {
  const temp = await mkdtemp(join(root, "apps/desktop/.context-rebuild-hybrid-"));
  try {
    const outfile = join(temp, "context-rebuild.mjs");
    await build({
      stdin: {
        contents: [
          `export {`,
          `  activeContextRebuildMark,`,
          `  canUndoContextRebuild,`,
          `  checkpointRebuildMode,`,
          `  contextOperationOutcome,`,
          `  isTaskFlowCompaction,`,
          `  projectableCompactionMarks,`,
          `  startsContextOperation,`,
          `} from "../src/lib/context-rebuild.ts";`,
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

test("hybrid rebuild events start and settle a manual rebuild pending", async () => {
  const lib = await loadContextRebuild();
  const pending = { requestId: 1, operation: "rebuild", phase: "queued" };

  // Canonical hybrid events: the runtime stamps `strategy: "task_flow"` on
  // start/failure and on success, and the installed mark records
  // `rebuildMode: "hybrid"` under that same strategy family.
  const hybridSuccess = {
    type: "compaction_end", ok: true, strategy: "task_flow", willRetry: false,
    mark: { strategy: "task_flow", rebuildMode: "hybrid" },
  };
  assert.equal(lib.contextOperationOutcome(hybridSuccess, "rebuild"), "completed");
  assert.equal(lib.isTaskFlowCompaction(hybridSuccess), true);
  const hybridFailure = { type: "compaction_end", ok: false, strategy: "task_flow", willRetry: false };
  assert.equal(lib.contextOperationOutcome(hybridFailure, "rebuild"), "failed");
  assert.equal(
    lib.startsContextOperation({ type: "compaction_start", reason: "manual", strategy: "task_flow" }, pending),
    true,
  );

  // Legacy family still settles; ordinary work and the inverse never do.
  assert.equal(lib.contextOperationOutcome({ type: "compaction_end", ok: true, strategy: "task_flow" }, "rebuild"), "completed");
  assert.equal(lib.contextOperationOutcome({ type: "compaction_end", ok: true, strategy: "summary" }, "rebuild"), undefined);
  assert.equal(lib.contextOperationOutcome({ type: "compaction_end", ok: true, strategy: "context_restore" }, "rebuild"), undefined);
  assert.equal(lib.contextOperationOutcome(hybridSuccess, "undo"), undefined);
  assert.equal(lib.contextOperationOutcome({ type: "compaction_end", ok: false, strategy: "context_restore" }, "undo"), "failed");
});

test("hybrid checkpoints project as the one active rebuild line, legacy modes keep their reading", async () => {
  const lib = await loadContextRebuild();
  const hybridByMode = { id: "h1", throughMessageId: "m3", generation: 2, summarized: false, strategy: "task_flow", rebuildMode: "hybrid" };

  assert.equal(lib.checkpointRebuildMode(hybridByMode), "hybrid");
  assert.equal(lib.checkpointRebuildMode({ strategy: "task_flow", rebuildMode: "message_flow" }), "message_flow");
  assert.equal(lib.checkpointRebuildMode({ strategy: "task_flow" }), undefined);

  // The shared lifecycle reads a hybrid checkpoint through its `task_flow`
  // strategy, so the active line and undo availability need no local fallback.
  assert.equal(lib.activeContextRebuildMark([hybridByMode])?.id, "h1");
  assert.equal(lib.canUndoContextRebuild([hybridByMode]), true);
  assert.equal(lib.canUndoContextRebuild([{ ...hybridByMode, strategy: "summary" }]), false);
  const projectedByMode = lib.projectableCompactionMarks([
    { id: "base", throughMessageId: "m1", generation: 1, summarized: true, strategy: "summary" },
    hybridByMode,
  ]);
  assert.deepEqual(projectedByMode.map((mark) => mark.id), ["base", "h1"]);
});

test("manual rebuild transport sends no mode and injects no legacy default", async () => {
  const slice = await read("apps/desktop/src/stores/slices/rebuild-slice.ts");
  assert.doesNotMatch(slice, /requestedRebuildMode/, "the store must not resolve a caller mode into a request mode");
  const requestBlock = slice.slice(slice.indexOf("const rebuildRequest"), slice.indexOf("api.rebuildContext(rebuildRequest)"));
  assert.ok(requestBlock.length > 0, "rebuild request construction not found");
  assert.doesNotMatch(requestBlock, /\bmode\b/, "the outgoing rebuild request must omit mode");
  const pendingBlock = slice.slice(slice.indexOf("pendingContextRebuilds: {"), slice.indexOf("}));", slice.indexOf("pendingContextRebuilds: {")));
  assert.doesNotMatch(pendingBlock, /\bmode\b/, "new pending records must carry no mode");

  const main = await read("apps/desktop/electron/main/ipc/agent-ipc.ts");
  const handler = main.slice(
    main.indexOf("handle(IPC.invoke.agentRebuildContext,"),
    main.indexOf("\n  handle(", main.indexOf("handle(IPC.invoke.agentRebuildContext,") + 1),
  );
  assert.ok(handler.length > 0, "rebuild handler not found");
  assert.doesNotMatch(handler, /DEFAULT_CONTEXT_REBUILD_MODE/, "Electron must not inject the legacy default mode");
  assert.doesNotMatch(handler, /req\.mode/, "Electron must not read a caller mode");
  assert.doesNotMatch(handler, /rebuildMode:\s*mode/, "Electron must not forward a resolved mode to the sidecar");
  assert.doesNotMatch(handler, /taskFlowCheckpointId\([^,]+,\s*mode\)/, "timeout reconcile must not match by requested mode");
  // The crash repairs stay: bounded admission and bounded deadline reconcile
  // over the narrow context state — never a transcript read.
  assert.equal((handler.match(/fetchSessionContextState\(host, req\.sessionId\)/g) ?? []).length, 2, "rebuild reads context state at admission and at reconcile");
  assert.doesNotMatch(handler, /"session\.get",/, "rebuild must not fetch the transcript body");
  assert.match(handler, /landed === null \|\| landed === startedWith/);
});

test("the rebuild row labels hybrid with the generic copy, never a legacy projection", async () => {
  const row = await read("apps/desktop/src/features/chat/transcript/ContextRebuildRow.tsx");
  assert.match(row, /message_flow/, "legacy message-flow checkpoints keep their label branch");
  assert.match(row, /chat\.contextRebuildRow/, "hybrid/task checkpoints use the generic existing row copy");
  assert.doesNotMatch(row, /contextRebuildMode\(mark\)/, "the row must not default an absent/hybrid mode through the legacy normalizer");
  assert.match(row, /checkpointRebuildMode/, "the row reads the checkpoint's own recorded mode structurally");
});
async function loadRowRenderer() {
  const temp = await mkdtemp(join(root, "apps/desktop/.context-rebuild-row-"));
  try {
    const outfile = join(temp, "context-rebuild-row.mjs");
    await build({
      stdin: {
        contents: [
          `import React from "react";`,
          `import { renderToStaticMarkup } from "react-dom/server";`,
          `import i18n from "i18next";`,
          `import { initReactI18next } from "react-i18next";`,
          `import { catalogs, flattenCatalog } from "@pi-desktop/i18n";`,
          `import { contextCompactionMark } from "@pi-desktop/shared";`,
          `import { ContextRebuildRow } from "../src/features/chat/transcript/ContextRebuildRow.tsx";`,
          `await i18n.use(initReactI18next).init({`,
          `  lng: "en", keySeparator: false, fallbackLng: "en",`,
          `  resources: { en: { translation: flattenCatalog(catalogs.en) }, "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) } },`,
          `  interpolation: { escapeValue: false },`,
          `});`,
          `export function renderRow(mark, lng) {`,
          `  i18n.changeLanguage(lng);`,
          `  return renderToStaticMarkup(React.createElement(ContextRebuildRow, { mark }));`,
          `}`,
          `export { contextCompactionMark };`,
          ``,
        ].join("\n"),
        resolveDir: join(root, "apps/desktop/test"),
        loader: "ts",
      },
      banner: { js: `import { createRequire } from "node:module"; const require = createRequire(import.meta.url);` },
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      alias: {
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
      },
      logLevel: "silent",
    });
    return await import(outfile);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function readRow(html) {
  const label = /transcript-rebuild-label">([^<]*)</.exec(html)?.[1];
  const savings = /data-estimate-savings="([^"]*)"/.exec(html)?.[1];
  const mode = /data-rebuild-mode="([^"]*)"/.exec(html)?.[1];
  assert.ok(label !== undefined, `row must render a label: ${html}`);
  return { label, savings: savings === undefined ? null : savings, mode };
}

const rowMetric = (beforeTokens, afterTokens, overrides = {}) => ({
  version: 1, beforeTokens, afterTokens, measurement: "estimate", ...overrides,
});
const rowMark = (overrides = {}) => ({
  id: "cp-row", throughMessageId: "m3", generation: 1, summaryTokens: 0,
  summarized: false, strategy: "task_flow", ...overrides,
});
test("the rebuild row states the recorded reduction for hybrid, fresh and persisted alike", async () => {
  const row = await loadRowRenderer();
  const metric = rowMetric(100_000, 72_000);

  // Fresh: the mark a live compaction_end event carries for a hybrid rebuild.
  const freshHybrid = rowMark({ rebuildMode: "hybrid", contextUsage: metric });
  assert.deepEqual(readRow(row.renderRow(freshHybrid, "en")), {
    label: "Context rebuilt · ~28% smaller", savings: "28", mode: "hybrid",
  });
  assert.deepEqual(readRow(row.renderRow(freshHybrid, "zh-CN")), {
    label: "上下文已重建 · 精简约 28%", savings: "28", mode: "hybrid",
  });

  // Persisted/reopened: the durable record mapped back through the shared
  // contract keeps both the recorded hybrid projection and its metric, and
  // renders the same line in both shipped locales.
  const persisted = row.contextCompactionMark({
    id: "cp-persisted", throughMessageId: "m3", summary: "[hybrid rebuild: x]",
    retainedTail: [], providerId: "p", modelId: "m", createdAt: "2020-01-01T00:00:00Z",
    details: { strategy: "task_flow", generation: 2, rebuildMode: "hybrid", contextUsage: metric },
  });
  assert.equal(persisted.rebuildMode, "hybrid");
  assert.deepEqual(persisted.contextUsage, metric);
  assert.deepEqual(readRow(row.renderRow(persisted, "en")), {
    label: "Context rebuilt · ~28% smaller", savings: "28", mode: "hybrid",
  });
  assert.deepEqual(readRow(row.renderRow(persisted, "zh-CN")), {
    label: "上下文已重建 · 精简约 28%", savings: "28", mode: "hybrid",
  });

  // Legacy checkpoints keep their own labels with the same recorded figure.
  assert.deepEqual(readRow(row.renderRow(rowMark({ contextUsage: metric }), "en")), {
    label: "Context rebuilt · ~28% smaller", savings: "28", mode: "task_flow",
  });
  assert.deepEqual(readRow(row.renderRow(rowMark({ rebuildMode: "message_flow", contextUsage: metric }), "en")), {
    label: "Context rebuilt · message flow · ~28% smaller", savings: "28", mode: "message_flow",
  });
  assert.deepEqual(readRow(row.renderRow(rowMark({ rebuildMode: "message_flow" }), "en")), {
    label: "Context rebuilt · message flow", savings: null, mode: "message_flow",
  });
});

test("the rebuild row invents no figure when a hybrid checkpoint recorded none, an unreadable one, or no reduction", async () => {
  const row = await loadRowRenderer();
  const plain = { label: "Context rebuilt", savings: null, mode: "hybrid" };
  const cases = [
    ["absent metric", rowMark({ rebuildMode: "hybrid" })],
    ["wrong version", rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric(100_000, 72_000, { version: 2 }) })],
    ["not an estimate", rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric(100_000, 72_000, { measurement: "billed" }) })],
    ["negative count", rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric(100_000, -1) })],
    ["non-numeric count", rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric("100000", 72_000) })],
    ["equal pair", rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric(100_000, 100_000) })],
    ["worse pair", rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric(100_000, 120_000) })],
  ];
  for (const [name, mark] of cases) {
    assert.deepEqual(readRow(row.renderRow(mark, "en")), plain, name);
  }
  // Rounding edge, unchanged from the pre-hybrid row: a real but sub-half
  // percent reduction rounds to a whole 0, and the ratio never reaches 100.
  assert.deepEqual(
    readRow(row.renderRow(rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric(100_000, 99_999) }), "en")),
    { label: "Context rebuilt · ~0% smaller", savings: "0", mode: "hybrid" },
  );
  assert.deepEqual(
    readRow(row.renderRow(rowMark({ rebuildMode: "hybrid", contextUsage: rowMetric(100, 1) }), "en")),
    { label: "Context rebuilt · ~99% smaller", savings: "99", mode: "hybrid" },
  );
});
