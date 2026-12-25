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
