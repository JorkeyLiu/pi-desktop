/**
 * Test-local instrumentation for the snapshot collections, built the way
 * the shipped code is NOT: an esbuild bundle whose onLoad transform wraps
 * the production `snapshot-collections.ts` source with two counters —
 * nodes created (seqNode/mapNode returns) and walk visits (seqWalkRange
 * entries). The transform is anchored on exact production source lines and
 * throws when an anchor is missing, so a production refactor that moves
 * node creation or traversal fails these tests loudly instead of silently
 * counting nothing.
 *
 * Nothing here touches the production module: the counters live only in
 * the bundled copy inside a scratch temp directory, deleted on dispose.
 * The shipped runtime has no sink, no global, and no observer state.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const esbuild = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const collectionsPath = join(root, "apps/desktop/src/lib/snapshot-collections.ts");
const projectionPath = join(root, "apps/desktop/src/lib/transcript-projection.ts");
const turnsPath = join(root, "apps/desktop/src/lib/assistant-turns.ts");
const sessionTranscriptPath = join(root, "apps/desktop/src/lib/session-transcript.ts");
const announcementPath = join(root, "packages/shared/src/announcement-order.ts");
const updatesPath = join(root, "apps/desktop/src/lib/session-transcript-updates.ts");
const runtimePath = join(root, "apps/desktop/src/stores/runtime/session-runtime.ts");

/**
 * Growth-diagnostic counters, bundle-local alongside the treap counters.
 * Every increment is spliced in by an exact anchored transform in
 * `instrumentedGrowthSource()` below: if production text drifts, the load
 * throws instead of silently counting nothing. No production API, global,
 * or monkeypatch is involved; the counters exist only in the scratch
 * bundle this module builds.
 *
 * - sourceArrayCopiedRefs: elements written by a whole-array copy of the
 *   loaded message list (`[...messages]`, `messages.slice()`, and the
 *   insertMessageByAnnouncementOrder splice copy in the shared package).
 * - sourceArrayCopyCalls: how many such copies ran in the measured window.
 * - blockListCopiedRefs: entries copied when a snapshot's block list is
 *   cloned (`snapshot.blocks.slice()`).
 * - blockRowRefsCopied: rows copied into fresh 64-row blocks
 *   (`next.slice(start, start + SESSION_MESSAGE_BLOCK_SIZE)` and the
 *   append-tail block rebuild, anchored per site).
 * - announcementRowsInspected: rows examined by
 *   insertMessageByAnnouncementOrder (reused-seed `some` scan + coordinate
 *   tail walk + splice tail shift) and by preserveFullChildRows' `some`.
 * - projectionBlocksScanned: blocks visited by mixedTransition's prefix
 *   scan, and changedBlocksCompared / changedBlockRowsCompared for the
 *   blocks it actually compares row-by-row.
 */
const growthAnchors = [
  // session-transcript.ts — replacement path copies the whole list. The
  // three-line context is unique to upsertLiveSessionMessage (the same
  // `normalized.slice()` line also serves the preparing/execution paths).
  [sessionTranscriptPath, "session-transcript.ts",
    "  const next = normalized.slice();\n  next[index] = preserveChainDescription(preserveChildRunFacts(preservePlanHistory(\n    preserveAnnounceOrder(message, normalized[index]),",
    "  __growth.sourceArrayCopyCalls += 1; __growth.sourceArrayCopiedRefs += normalized.length;\n  const next = normalized.slice();\n  next[index] = preserveChainDescription(preserveChildRunFacts(preservePlanHistory(\n    preserveAnnounceOrder(message, normalized[index]),"],
  // session-transcript-updates.ts — block-list clones, one per registration
  // path (`snapshot.blocks.slice()` alone occurs twice).
  [updatesPath, "session-transcript-updates.ts",
    "const blocks = snapshot.blocks.slice();\n  const changedBlocks",
    "__growth.blockListCopyCalls += 1; __growth.blockListCopiedRefs += snapshot.blocks.length; const blocks = snapshot.blocks.slice();\n  const changedBlocks"],
  [updatesPath, "session-transcript-updates.ts",
    "const blocks = snapshot.blocks.slice();\n  const blockIndex = Math.floor(previous.length / SESSION_MESSAGE_BLOCK_SIZE);",
    "__growth.blockListCopyCalls += 1; __growth.blockListCopiedRefs += snapshot.blocks.length; const blocks = snapshot.blocks.slice();\n  const blockIndex = Math.floor(previous.length / SESSION_MESSAGE_BLOCK_SIZE);"],
  // Block rows: changed-block rebuild in registerSessionMessageReplacements.
  [updatesPath, "session-transcript-updates.ts",
    "blocks[blockIndex] = Object.freeze(next.slice(start, start + SESSION_MESSAGE_BLOCK_SIZE));",
    "__growth.blockRowRefsCopied += Math.min(SESSION_MESSAGE_BLOCK_SIZE, next.length - start); blocks[blockIndex] = Object.freeze(next.slice(start, start + SESSION_MESSAGE_BLOCK_SIZE));"],
  // Block rows: append-tail block rebuild in registerSessionMessageAppend.
  [updatesPath, "session-transcript-updates.ts",
    "blocks[blockIndex] = Object.freeze(next.slice(blockIndex * SESSION_MESSAGE_BLOCK_SIZE));",
    "__growth.blockRowRefsCopied += Math.min(SESSION_MESSAGE_BLOCK_SIZE, next.length - blockIndex * SESSION_MESSAGE_BLOCK_SIZE); blocks[blockIndex] = Object.freeze(next.slice(blockIndex * SESSION_MESSAGE_BLOCK_SIZE));"],
  // Block rows: insert rebuild loop (first iteration copies the tail block).
  [updatesPath, "session-transcript-updates.ts",
    "blocks.push(Object.freeze(next.slice(start, start + SESSION_MESSAGE_BLOCK_SIZE)));",
    "__growth.blockRowRefsCopied += Math.min(SESSION_MESSAGE_BLOCK_SIZE, next.length - start); blocks.push(Object.freeze(next.slice(start, start + SESSION_MESSAGE_BLOCK_SIZE)));"],
  // transcript-projection.ts — mixedTransition prefix scan.
  [projectionPath, "transcript-projection.ts",
    "for (let blockIndex = 0; blockIndex < state.source.blocks.length; blockIndex++) {",
    "for (let blockIndex = 0; blockIndex < state.source.blocks.length; blockIndex++) { __growth.projectionBlocksScanned += 1;"],
  [projectionPath, "transcript-projection.ts",
    "    if (block === previousBlock) continue;",
    "    if (block === previousBlock) continue;\n    __growth.changedBlocksCompared += 1; __growth.changedBlockRowsCompared += previousBlock.length;"],
  // announcement-order.ts — insertMessageByAnnouncementOrder: position
  // probes, reused-seed `some` rows examined, whole-list copies, and the
  // splice tail shift. Each anchor carries enough context to be unique in
  // the file; the exactly-once check in applyAnchoredTransform enforces it.
  [announcementPath, "announcement-order.ts",
    "): T[] {\n  const position = positionOf(message);",
    "): T[] {\n  __growth.announcementPositionProbes += 1;\n  const position = positionOf(message);"],
  [announcementPath, "announcement-order.ts",
    "if (position === undefined) return [...messages, message];",
    "if (position === undefined) { __growth.sourceArrayCopyCalls += 1; __growth.sourceArrayCopiedRefs += messages.length; return [...messages, message]; }"],
  [announcementPath, "announcement-order.ts",
    "messages.some((row) => row.announceOrder === rawOrder)",
    "messages.some((row) => { __growth.announcementRowsInspected += 1; return row.announceOrder === rawOrder; })"],
  [announcementPath, "announcement-order.ts",
    "    return [...messages, message];\n  }\n  let at = messages.length;",
    "    __growth.sourceArrayCopyCalls += 1; __growth.sourceArrayCopiedRefs += messages.length; return [...messages, message];\n  }\n  let at = messages.length;"],
  [announcementPath, "announcement-order.ts",
    "    const previous = positionOf(messages[at - 1]);",
    "    __growth.announcementPositionProbes += 1; __growth.announcementRowsInspected += 1; const previous = positionOf(messages[at - 1]);"],
  [announcementPath, "announcement-order.ts",
    "if (at === messages.length) return [...messages, message];",
    "if (at === messages.length) { __growth.sourceArrayCopyCalls += 1; __growth.sourceArrayCopiedRefs += messages.length; return [...messages, message]; }"],
  [announcementPath, "announcement-order.ts",
    "  const next = [...messages];\n  next.splice(at, 0, message);",
    "  __growth.sourceArrayCopyCalls += 1; __growth.sourceArrayCopiedRefs += messages.length; __growth.announcementRowsInspected += messages.length - at;\n  const next = [...messages];\n  next.splice(at, 0, message);"],
  // session-transcript.ts — preserveFullChildRows' `some` fallback. The
  // primary path reads the registered snapshot's exact projected count and
  // never reaches this scan when registration proves absence; the counter
  // therefore records only scans that actually run (unknown provenance).
  [sessionTranscriptPath, "session-transcript.ts",
    "    incoming.some(isProjectedChildMessage);",
    "    (__growth.preserveChildRowsInspected += incoming.length, incoming.some(isProjectedChildMessage));"],
  // session-runtime.ts — cacheSessionTranscript's window-marker `some`
  // fallback, likewise reached only when no registered count is trusted.
  [runtimePath, "session-runtime.ts",
    "        normalized.some(isProjectedChildMessage);",
    "        (__growth.cacheMarkerRowsInspected += normalized.length, normalized.some(isProjectedChildMessage));"],
];

async function applyAnchoredTransform(path, label, anchor, replacement, sourceMap) {
  let source = sourceMap.get(path);
  if (source === undefined) source = await readFile(path, "utf8");
  const hits = source.split(anchor).length - 1;
  if (hits !== 1) {
    throw new Error(
      `growth instrumentation anchor must occur exactly once (${hits} hits) in ${label}: ${JSON.stringify(anchor.slice(0, 80))} — the transform is stale`,
    );
  }
  sourceMap.set(path, source.replace(anchor, replacement));
}

function emptyGrowthCounts() {
  return {
    sourceArrayCopiedRefs: 0,
    sourceArrayCopyCalls: 0,
    blockListCopiedRefs: 0,
    blockListCopyCalls: 0,
    blockRowRefsCopied: 0,
    announcementRowsInspected: 0,
    announcementPositionProbes: 0,
    preserveChildRowsInspected: 0,
    cacheMarkerRowsInspected: 0,
    projectionBlocksScanned: 0,
    changedBlocksCompared: 0,
    changedBlockRowsCompared: 0,
  };
}

const seqNodeReturn =
  "return { value, priority, size: 1 + seqSize(left) + seqSize(right), left, right };";
const mapNodeReturn =
  "return { key, value, priority, size: 1 + mapSize(left) + mapSize(right), left, right };";
const walkGuard = "): Generator<T> {\n  if (!node || lo >= to || lo + node.size <= from) return;";

async function instrumentedCollectionsSource() {
  const source = await readFile(collectionsPath, "utf8");
  const anchors = [
    [seqNodeReturn, `__counts.created += 1; ${seqNodeReturn}`],
    [mapNodeReturn, `__counts.created += 1; ${mapNodeReturn}`],
    [walkGuard, "): Generator<T> {\n  __counts.visited += 1;\n  if (!node || lo >= to || lo + node.size <= from) return;"],
  ];
  let instrumented = source;
  for (const [anchor, replacement] of anchors) {
    if (!instrumented.includes(anchor)) {
      throw new Error(
        `snapshot instrumentation anchor missing in snapshot-collections.ts: ${JSON.stringify(anchor.slice(0, 60))}… — the transform is stale`,
      );
    }
    instrumented = instrumented.replace(anchor, replacement);
  }
  return `export const __counts = { created: 0, visited: 0 };\n${instrumented}`;
}

/**
 * The growth-diagnostic sources: every file in `growthAnchors` plus the
 * collections, read once, transformed in place (exactly-once anchored
 * replacements; a miss throws at load), and keyed by the absolute path
 * esbuild resolves the production imports to. The shared counters object
 * lives in the instrumented collections module (which imports nothing,
 * so the back-import cannot cycle); every other transformed file imports
 * that one binding, so all anchored increments land on the single object
 * the bundle entry re-exports. Production code never imports the counter.
 */
async function instrumentedGrowthSources() {
  const sourceMap = new Map();
  for (const [path, label, anchor, replacement] of growthAnchors) {
    await applyAnchoredTransform(path, label, anchor, replacement, sourceMap);
  }
  const collections = await instrumentedCollectionsSource();
  const byPath = new Map();
  const growthImport =
    `import { __growth } from ${JSON.stringify(collectionsPath)};\n`;
  for (const [path, source] of sourceMap) {
    byPath.set(path, `${growthImport}${source}`);
  }
  byPath.set(collectionsPath, collections.replace(
    "export const __counts = { created: 0, visited: 0 };",
    `export const __counts = { created: 0, visited: 0 };\nexport const __growth = ${JSON.stringify(emptyGrowthCounts())};`,
  ));
  return byPath;
}

let sequence = 0;

async function bundle(entryContents, { growth = false } = {}) {
  const source = growth
    ? await instrumentedGrowthSources()
    : new Map([[collectionsPath, await instrumentedCollectionsSource()]]);
  const plugin = {
    name: "snapshot-instrumentation",
    setup(builder) {
      const absoluteCandidate = (args) => {
        // ESM-style `.js` specifiers (`./announcement-order.js`) name the
        // sibling `.ts` source; bare relative specifiers gain `.ts`.
        const stripJs = (p) => (p.endsWith(".js") ? `${p.slice(0, -3)}.ts` : p);
        if (args.path.startsWith("/")) return stripJs(args.path);
        if (!args.importer || !args.importer.startsWith("/")) return null;
        const base = stripJs(resolve(join(args.importer, ".."), args.path));
        return base.endsWith(".ts") || base.endsWith(".tsx") ? base : `${base}.ts`;
      };
      builder.onResolve({ filter: /snapshot-collections(?:\.ts)?$/ }, (args) => {
        const canonical = absoluteCandidate(args) ?? collectionsPath;
        if (source.has(canonical)) return { path: canonical, namespace: "snapshot-instrumentation" };
        return { path: "instrumented-snapshot-collections", namespace: "snapshot-instrumentation" };
      });
      builder.onResolve({ filter: /.*/ }, (args) => {
        const resolved = absoluteCandidate(args);
        if (resolved && source.has(resolved)) {
          return { path: resolved, namespace: "snapshot-instrumentation" };
        }
        // Imports from an instrumented (custom-namespace) file cannot use
        // esbuild's default resolver, which only knows the file namespace.
        // Resolve sibling .ts/.tsx files explicitly as plain file paths.
        if (args.importer && args.namespace === "snapshot-instrumentation" && resolved) {
          for (const candidate of [resolved, resolved.replace(/\.ts$/, ".tsx")]) {
            if (existsSync(candidate)) return { path: candidate };
          }
        }
        return undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: "snapshot-instrumentation" }, (args) => {
        const contents = source.get(args.path);
        if (!contents) throw new Error(`no instrumented source for ${args.path}`);
        return { contents, loader: "ts" };
      });
    },
  };
  const temp = await mkdtemp(join(tmpdir(), "snapshot-instrumentation-"));
  const outfile = join(temp, `bundle-${sequence++}.mjs`);
  try {
    await esbuild.build({
      stdin: {
        contents: `${entryContents}\nexport { __counts } from ${JSON.stringify(collectionsPath)};`,
        resolveDir: root,
        loader: "ts",
      },
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "silent",
      alias: { "@pi-desktop/shared": join(root, "packages/shared/src") },
      loader: { ".css": "empty", ".svg": "empty", ".woff": "empty", ".woff2": "empty" },
      plugins: [plugin],
    });
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
  const module = await import(outfile);
  const counts = module.__counts;
  if (!counts || typeof counts.created !== "number" || typeof counts.visited !== "number") {
    await rm(temp, { recursive: true, force: true });
    throw new Error("instrumented bundle did not expose __counts — onLoad transform did not apply");
  }
  const growthCounts = module.__growth;
  if (growthCounts !== undefined && (!growthCounts || typeof growthCounts.sourceArrayCopiedRefs !== "number")) {
    await rm(temp, { recursive: true, force: true });
    throw new Error("growth bundle did not expose __growth — anchored transforms did not apply");
  }
  return {
    module,
    counts,
    growth: growthCounts,
    resetCounts() {
      counts.created = 0;
      counts.visited = 0;
      if (growthCounts) Object.assign(growthCounts, emptyGrowthCounts());
    },
    async dispose() {
      await rm(temp, { recursive: true, force: true });
    },
  };
}

/**
 * Bundle only `snapshot-collections.ts` (instrumented) for the collection
 * unit tests. Returns the collections' public API plus the live counters.
 */
export async function loadInstrumentedSnapshotCollections() {
  const { module, counts, resetCounts, dispose } = await bundle(
    `export * from ${JSON.stringify(collectionsPath)};`,
  );
  return {
    emptySnapshotMap: module.emptySnapshotMap,
    snapshotMapOf: module.snapshotMapOf,
    snapshotSequenceOf: module.snapshotSequenceOf,
    counts,
    resetCounts,
    dispose,
  };
}

/**
 * Bundle the real projection graph (`getTranscriptProjection` +
 * `upsertLiveSessionMessage` + the full-builder oracle) with the
 * instrumented collections, for copy-bound tests through the public seam.
 */
export async function loadInstrumentedTranscriptProjection() {
  const { module, counts, resetCounts, dispose } = await bundle(
    [
      `export { getTranscriptProjection } from ${JSON.stringify(projectionPath)};`,
      `export { upsertLiveSessionMessage } from ${JSON.stringify(sessionTranscriptPath)};`,
      `export { buildTranscriptEntries } from ${JSON.stringify(turnsPath)};`,
    ].join("\n"),
  );
  return {
    getTranscriptProjection: module.getTranscriptProjection,
    upsertLiveSessionMessage: module.upsertLiveSessionMessage,
    buildTranscriptEntries: module.buildTranscriptEntries,
    counts,
    resetCounts,
    dispose,
  };
}

/**
 * Bundle the full loaded-history update wiring for the growth diagnostic:
 * the real `upsertLiveSessionMessage`, the real
 * `getTranscriptProjection`, the independent `buildTranscriptEntries`
 * oracle, and the real `createSessionRuntime` (its `cacheSessionTranscript`
 * is the only store path that reads the whole list on every publication).
 * Every anchored growth counter in `growthAnchors` is live in this graph,
 * alongside the treap `__counts`. The `__growth` re-export is appended by
 * `bundle()` itself when the entry asks for the collections module — see
 * `bundle()`; here it is pulled through the entry explicitly so a missing
 * transform fails at load rather than reporting zeros.
 */
export async function loadInstrumentedTranscriptGrowth() {
  const { module, counts, growth, resetCounts, dispose } = await bundle(
    [
      `export { getTranscriptProjection } from ${JSON.stringify(projectionPath)};`,
      `export { upsertLiveSessionMessage } from ${JSON.stringify(sessionTranscriptPath)};`,
      `export { buildTranscriptEntries } from ${JSON.stringify(turnsPath)};`,
      `export { createSessionRuntime } from ${JSON.stringify(runtimePath)};`,
      `export { __growth } from ${JSON.stringify(collectionsPath)};`,
      `export { getSessionMessageSnapshot } from ${JSON.stringify(updatesPath)};`,
    ].join("\n"),
    { growth: true },
  );
  if (!growth || growth !== module.__growth) {
    await dispose();
    throw new Error("growth bundle did not expose the shared __growth counters");
  }
  return {
    getTranscriptProjection: module.getTranscriptProjection,
    upsertLiveSessionMessage: module.upsertLiveSessionMessage,
    buildTranscriptEntries: module.buildTranscriptEntries,
    createSessionRuntime: module.createSessionRuntime,
    getSessionMessageSnapshot: module.getSessionMessageSnapshot,
    counts,
    growth,
    resetCounts,
    dispose,
  };
}
