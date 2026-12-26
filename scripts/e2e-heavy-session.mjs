#!/usr/bin/env node
/**
 * Heavy-session benchmark: independent Electron-main producer -> isolated
 * preload IPC -> real production store + ChatTranscript/SubagentDock.
 *
 * This is an integration benchmark for the producer->renderer slice only.
 * It is NOT a full Runtime->Host E2E: no agent runtime, no host-core, no
 * provider, and no running Desktop instance are involved, and upstream
 * waits before emission (sidecar stdio, session input hydration) are NOT
 * measured. Synthetic events only; no paid API; isolated temp profile.
 *
 * exits 0 when correctness holds. `--assert-budgets` additionally exits 2
 * when a provisional budget is exceeded (dom-visible card p95 250ms,
 * terminal UI commit 500ms, drain 1s). Correctness failures (lost/out-of-order
 * events, terminal mismatch, timeouts, renderer errors) always exit 1.
 * The 500ms terminal budget gates REAL terminal UI evidence (first React
 * commit consuming the post-agent_end idle state), NOT the old
 * `terminalFinalMs` (finalAck - terminalEmitted), which measured benchmark
 * finalize cost and is now reported informationally as
 * `finalizationRoundTrip`.
 * Budgets are provisional reference targets, not claims of compliance.
 *
 * "DOM-visible" is a paint proxy: rAF sampling proves row text reached the
 * DOM by that frame, not that a frame was painted. A capturePage screenshot
 * of the final state is saved beside the JSON as final-state evidence.
 *
 * Usage:
 *   node scripts/e2e-heavy-session.mjs --check [--mode l3-text] [--events N]
 *   node scripts/e2e-heavy-session.mjs --mode quick --json <path>
 *   node scripts/e2e-heavy-session.mjs --mode l3-lifecycle --events 800 \
 *     --duration-ms 10000 --json <path> [--assert-budgets]
 *   [--overlay-head]  bundle every tracked production-source file that
 *     differs from HEAD (dynamically enumerated under apps/desktop/src +
 *     packages/<pkg>/src, tests excluded) from `git show HEAD:<path>` instead
 *     of the worktree, for old-vs-new comparable runs; identity is recorded
 *     as `sourceOverlay` + `bundleSha256` and corrected in
 *     `sourceManifest`. Added/untracked production-source files are
 *     recorded as newOnly (no HEAD version exists to overlay): legal when
 *     the old graph never loads them, a hard failure if it does. Delta
 *     statuses other than modified/added (delete/rename/...) are
 *     unsupported and fail closed.
 *   [--overlay-head-file <path>]  single-file variant of the same overlay
 *     engine: bundle exactly one tracked HEAD production source (given as
 *     a workspace-relative path, e.g.
 *     apps/desktop/src/lib/session-transcript-updates.ts) from
 *     `git show HEAD:<path>` while every other input stays the current
 *     worktree, for exact-one-file before/after comparisons. Mutually
 *     exclusive with `--overlay-head`. The record carries `selected`
 *     origin/hash; post-build verification fails closed unless the
 *     selected file was actually consumed by the bundle.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";
import { labelForMeasuredFixture, resolveConfig } from "./e2e/heavy-session-config.mjs";

const root = join(dirname(new URL(import.meta.url).pathname), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);

export const BUDGETS = {
  provisional: true,
  cardDomVisibleP95Ms: 250,
  terminalUiMs: 500,
  drainMs: 1000,
};

const CLOCKS = {
  emittedWallMs: "Date.now() in Electron main at webContents.send (same-host wall clock)",
  handlerWallMs: "Date.now() in renderer at IPC handler entry. Cross-process split = handlerWall - calibrationOffset - emittedWall; offset is the median of 7 calibration pings (rendererWall-mainWall). Same host, so the offset should be near 0; spread is reported as uncertainty.",
  handlerDurationMs: "single-renderer performance.now() around production handleAgentEvent",
  handlerEndWallMs: "Date.now() in renderer at production handleAgentEvent exit (handlerWallMs is entry); handlerDurationMs remains the performance.now() entry->exit span",
  supersededDomWallMs: "for observation=superseded events only: domWallMs of the proving later same-entity observation (supersededBySeq). The seq's effective DOM latency is an UPPER BOUND at this stamp, never its own observed latency; see stages.events / stages.notes emitted by the renderer",
  storeWallMs: "Date.now() at the zustand messages-identity commit that first includes the seq (frame batcher may coalesce several seqs into one commit)",
  domWallMs: "Date.now() at the first rAF sample whose row textContent contains the event predicate. DOM-VISIBLE / PAINT PROXY ONLY: rAF is not proof of a painted frame. Final state is additionally capturePage-screenshotted.",
  terminalUiWallMs: "Date.now() in renderer at the first React commit (Surface useLayoutEffect witness, same running state passed to ChatTranscript as isRunning) consuming the post-agent_end idle state; emitted->commit is offset-corrected. Handler receipt/drain/final ack are NOT substitutes.",
  finalizePhaseWallMs: "Date.now() stamps delimiting the benchmark finalize phase in the renderer (drainSettled/domCatchUpEnd/reductionEnd/checksEnd/ackReady); finalizationRoundTripMs = main finalAckWallMs - terminalEmittedWallMs is benchmark cost, informational only, never a UI budget.",
  perfMs: "performance.now() in the owning process; only comparable within one process",
};

const INSTRUMENTED = [
  ["lib/subagent-title.ts", "subagentTaskTitles"],
  ["lib/subagent-chain-provider.tsx", "subagentChainKeysByIdentity"],
  ["lib/subagent-metrics-provider.tsx", "subagentChainMetricsByIdentity"],
  ["lib/subagent-chain.ts", "subagentChainCallIds"],
  ["lib/subagent-metrics.ts", "aggregateChainMetricsFromMessages"],
  ["lib/subagent-index.ts", "subagentTranscriptIndex"],
  ["lib/transcript-projection.ts", "getTranscriptProjection"],
  ["features/chat/composer/subagent-dock-model.ts", "collectDockSubagents"],
];

function counterWrapper(name) {
  return `
;(() => {
  const measured = ${name};
  ${name} = function (...args) {
    const slot = ((globalThis.__workloadCounters ??= {})[${JSON.stringify(name)}] ??= { calls: 0, rows: 0, ms: 0 });
    slot.calls += 1;
    const first = args[0];
    if (first != null && typeof first.length === "number") slot.rows += first.length;
    const started = performance.now();
    try {
      return measured.apply(this, args);
    } finally {
      slot.ms += performance.now() - started;
    }
  };
})();`;
}

const instrumentation = {
  name: "instrument-heavy-session-functions",
  setup(builder) {
    builder.onLoad(
      { filter: /(subagent-title|subagent-chain-provider|subagent-metrics-provider|subagent-metrics|subagent-chain|subagent-index|transcript-projection|subagent-dock-model)\.tsx?$/ },
      async ({ path }) => {
        const marker = "/apps/desktop/src/";
        const relative = path.slice(path.lastIndexOf(marker) + marker.length);
        const names = INSTRUMENTED.filter(([file]) => file === relative).map(([, name]) => name);
        let source = await readFileSync(path, "utf8");
        for (const name of names) {
          assert.match(source, new RegExp(`export function ${name}\\(`), `${relative} no longer declares export function ${name}; update the instrumentation`);
          source += counterWrapper(name);
        }
        return { contents: source, loader: path.endsWith(".tsx") ? "tsx" : "ts" };
      },
    );
  },
};

/**
 * Old-vs-new comparable runs (`--overlay-head`, harness only): bundle the
 * production-source files that differ from HEAD — enumerated dynamically
 * from the same git delta that defines "new", never a hand-maintained file
 * list — from `git show HEAD:<path>` instead of the worktree, via esbuild
 * onLoad contents: no working-tree switch, no product flag, no second
 * install. Enumeration roots are the production source roots only
 * (`apps/desktop/src`, `packages/<pkg>/src`); test dirs and test files
 * `__tests__/`) and docs/scripts are excluded. Rust under `crates/` is not
 * in this esbuild renderer graph, so a crates delta is recorded as
 * excluded, not overlaid. Added/untracked production-source files are
 * classified newOnly: they have no HEAD version, so nothing is forged
 * for them; the old bundle must not load them (post-build verified).
 * Delta statuses other than modified/added are unsupported and fail
 * closed, rather than being silently misclassified.
 * Every other bundle input is the current tree, so the only bundle delta
 * is the enumerated set. Identity is recorded in the result
 * (`sourceOverlay` with coverage + per-file sha256/bytes + `bundleSha256`)
 * and `sourceManifest` entries for overlaid paths are corrected to the
 * overlay hashes so the manifest never claims the worktree hash for an old
 * bundle. Raw bytes come from execFileSync without encoding/trim
 * (hash-exact).
 */
const OVERLAY_SRC_ROOTS = ["apps/desktop/src", "packages"];

function isOverlayProductionSource(rel) {
  if (rel.includes("/test/") || rel.includes("/__tests__/") || /\.(test|spec)\.[tj]sx?$/.test(rel)) return false;
  if (rel.startsWith("apps/desktop/src/")) return true;
  return /^packages\/[^/]+\/src\//.test(rel);
}

/**
 * Validate a `--overlay-head-file` selection: exactly one workspace-relative
 * production runtime source (`apps/desktop/src/**` or `packages/<pkg>/src/**`,
 * `.ts`/`.tsx` only). Fails closed on empty/absolute/traversal/backslash/
 * empty-segment paths, docs/scripts/test/spec files, non-renderer runtime
 * trees (crates/, out/, node_modules/), and secret-shaped names. Pure and
 * exported for focused tests. Tracked-HEAD existence is proven by the
 * overlay builder (`git show HEAD:<path>`), not by this lexical check.
 */
export function validateSingleFileOverlayPath(raw) {
  const fail = (why) => {
    throw new Error(`--overlay-head-file: ${why} ("${String(raw ?? "")}")`);
  };
  if (typeof raw !== "string" || raw.length === 0) fail("requires a workspace-relative production-source path");
  if (raw.includes("\\") || raw.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    fail("path must be workspace-relative (no absolute, drive, URL, or backslash form)");
  }
  const segments = raw.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    fail("path must be a clean workspace-relative path (no traversal, `.`/`..`, or empty segments)");
  }
  const base = segments[segments.length - 1];
  if (base.startsWith(".") || /(secret|credential|token|password|api[-_]?key|\.env)/i.test(base)) {
    fail("secret-shaped paths are not overlayable production sources");
  }
  if (!/\.(ts|tsx)$/.test(base) || /\.(test|spec)\.[tj]sx?$/.test(base)) {
    fail("path must be a runtime .ts/.tsx production source (not test/spec/style/data)");
  }
  if (!isOverlayProductionSource(raw)) {
    fail("path must be under apps/desktop/src/ or packages/<pkg>/src/ (runtime sources only; docs/test/scripts/crates/out are excluded)");
  }
  return raw;
}

/**
 * Parse the overlay mode from argv. `--overlay-head` (all HEAD-delta files)
 * and `--overlay-head-file <path>` (exactly one file) are mutually
 * exclusive; a repeated or value-less single-file flag fails closed. Pure
 * and exported for focused tests.
 */
export function parseOverlaySelection(argv) {
  const args = argv ?? [];
  const allHead = args.includes("--overlay-head");
  const occurrences = args.filter((a) => a === "--overlay-head-file").length;
  if (allHead && occurrences > 0) {
    throw new Error("--overlay-head and --overlay-head-file are mutually exclusive; pass at most one overlay mode");
  }
  if (occurrences > 1) {
    throw new Error("--overlay-head-file takes exactly one path (exactly one occurrence allowed)");
  }
  if (occurrences === 0) return allHead ? { mode: "all-head" } : { mode: "none" };
  const value = args[args.indexOf("--overlay-head-file") + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error("--overlay-head-file requires a workspace-relative production-source path");
  }
  return { mode: "single-file", path: validateSingleFileOverlayPath(value) };
}

/**
 * Classify one git delta (same source that defines "new") into:
 * modified (tracked M: HEAD version exists, overlay replaces it),
 * added/newOnly (staged A or untracked: no HEAD version, recorded with
 * worktree identity, never forged), and unsupported (D/R/C/T/...:
 * explicitly not handled here, fails closed upstream). Pure and
 * exported for focused tests; `nameStatusZ` is the NUL-split token
 * stream of `git diff --name-status -z HEAD`.
 */
export function classifyOverlayDelta(nameStatusTokens, untrackedPaths) {
  const modified = new Set();
  const added = new Map();
  const unsupported = [];
  const tokens = (nameStatusTokens ?? []).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!/^[A-Z]\d*$/.test(status)) continue;
    const path = tokens[i + 1] ?? "";
    const extra = /^[RC]/.test(status) ? tokens[i + 2] ?? "" : "";
    if (extra) i += 1;
    i += 1;
    if (!isOverlayProductionSource(path)) continue;
    if (status === "M") modified.add(path);
    else if (status === "A") added.set(path, "git-added");
    else unsupported.push({ path, status, ...(extra ? { extraPath: extra } : {}) });
  }
  for (const rel of [...new Set(untrackedPaths ?? [])].sort()) {
    if (isOverlayProductionSource(rel) && !modified.has(rel)) added.set(rel, "untracked");
  }
  return {
    modified: [...modified].sort(),
    added: [...added.entries()].map(([path, origin]) => ({ path, origin })).sort((a, b) => a.path.localeCompare(b.path)),
    unsupported,
  };
}

function enumerateOverlayFiles() {
  const runZ = (args) =>
    execFileSync("git", ["-C", root, ...args]).toString("utf8").split("\0").filter(Boolean);
  const tracked = runZ(["diff", "--name-status", "-z", "HEAD", "--", ...OVERLAY_SRC_ROOTS]);
  const untracked = runZ(["ls-files", "--others", "--exclude-standard", "-z", "--", ...OVERLAY_SRC_ROOTS]);
  const cratesDelta = runZ(["diff", "--name-only", "-z", "HEAD", "--", "crates"]);
  return {
    ...classifyOverlayDelta(tracked, untracked),
    cratesDeltaExcluded: [...new Set(cratesDelta)].sort(),
  };
}

function buildOldHeadOverlay(selection = { mode: "all-head" }) {
  const single = selection?.mode === "single-file";
  const label = single ? "--overlay-head-file" : "--overlay-head";
  const selectedPath = single ? validateSingleFileOverlayPath(selection.path) : null;
  const { modified, added, unsupported, cratesDeltaExcluded } = enumerateOverlayFiles();
  const unsupportedSelected = selectedPath ? unsupported.filter((u) => u.path === selectedPath) : [];
  if (!single && unsupported.length > 0) {
    throw new Error(
      `--overlay-head: unsupported production-source delta statuses (only modified/added are handled): ${unsupported.map((u) => `${u.status}:${u.path}`).join(", ")}`,
    );
  }
  if (single && unsupportedSelected.length > 0) {
    throw new Error(
      `--overlay-head-file: selected path has an unsupported HEAD delta status (${unsupportedSelected.map((u) => `${u.status}:${u.path}`).join(", ")}); only a tracked modified HEAD source can be overlaid`,
    );
  }
  const targets = single ? [selectedPath] : modified;
  const byAbsPath = new Map();
  const files = [];
  for (const rel of targets) {
    let contents;
    try {
      contents = execFileSync("git", ["-C", root, "show", `HEAD:${rel}`]);
    } catch {
      throw new Error(
        `${label}: "${rel}" is not a tracked HEAD production source (git show HEAD:${rel} failed); untracked/added files have no HEAD version to overlay`,
      );
    }
    const entry = {
      path: rel,
      sha256: createHash("sha256").update(contents).digest("hex"),
      bytes: contents.length,
      source: `git show HEAD:${rel}`,
    };
    if (single) {
      const worktreePath = join(root, rel);
      if (!existsSync(worktreePath)) {
        throw new Error(`--overlay-head-file: selected worktree source "${rel}" does not exist; refusing a vacuous before/after pair`);
      }
      if (sha256File(worktreePath) === entry.sha256) {
        throw new Error(`--overlay-head-file: selected source "${rel}" is byte-identical to HEAD; there is no before/after delta to isolate`);
      }
    }
    byAbsPath.set(join(root, rel), contents.toString("utf8"));
    files.push(entry);
  }
  // newOnly: added/untracked production files have no HEAD version. Record
  // worktree identity (head: null) and forge nothing; whether the old
  // graph lawfully never loads them is decided post-build. In single-file
  // mode those files are worktree-identical in BOTH arms (they are simply
  // not selected for overlay), so they are recorded informationally and
  // never counted as baseline pollution.
  const newOnly = added.map(({ path, origin }) => ({
    path,
    origin,
    headSha256: null,
    sha256: sha256File(join(root, path)),
    bytes: statSync(join(root, path)).size,
  }));
  // Strong coverage check: the overlaid set must equal the target set
  // exactly (all enumerated modified for --overlay-head; the one selected
  // path for --overlay-head-file) — any divergence fails structured here
  // instead of mixing sources silently.
  const covered = new Set(files.map((f) => f.path));
  const uncovered = targets.filter((p) => !covered.has(p));
  const extra = files.map((f) => f.path).filter((p) => !targets.includes(p));
  if (uncovered.length > 0 || extra.length > 0) {
    throw new Error(
      `${label}: coverage mismatch uncovered=[${uncovered.join(", ")}] extra=[${extra.join(", ")}]`,
    );
  }
  const head = git(["rev-parse", "HEAD"]);
  if (single) {
    const selected = { path: files[0].path, origin: files[0].source, sha256: files[0].sha256, bytes: files[0].bytes };
    return {
      byAbsPath,
      record: {
        mode: "old-head-single-file",
        head,
        selected,
        enumeration:
          "single-file: exactly the selected tracked HEAD production source overlaid via git show HEAD:<path>; every other bundle input (including all other HEAD-delta files) is the identical current worktree in both arms",
        roots: OVERLAY_SRC_ROOTS,
        coverage: {
          enumeratedPaths: [selectedPath],
          enumerated: 1,
          covered: files.length,
          uncovered,
          extra,
          addedPaths: [],
          added: 0,
          cratesDeltaExcluded,
          fullDeltaPaths: modified,
          otherModifiedPaths: modified.filter((p) => p !== selectedPath),
          unsupportedDeltaPaths: unsupported.map((u) => `${u.status}:${u.path}`),
        },
        newOnly,
        files,
      },
    };
  }
  return {
    byAbsPath,
    record: {
      mode: "old-head",
      head,
      enumeration:
        "dynamic: git diff --name-status HEAD under apps/desktop/src + packages/*/src (tests excluded); modified=M overlaid from HEAD, added/untracked=newOnly (head null, recorded not forged), other statuses unsupported=fail; crates/ recorded as excluded (not in esbuild renderer graph)",
      roots: OVERLAY_SRC_ROOTS,
      coverage: {
        enumeratedPaths: modified,
        enumerated: modified.length,
        covered: files.length,
        uncovered,
        extra,
        addedPaths: newOnly.map((f) => f.path),
        added: newOnly.length,
        cratesDeltaExcluded,
      },
      newOnly,
      files,
    },
  };
}

function oldHeadOverlayPlugin(overlay) {
  return {
    name: "overlay-old-head-delta",
    setup(builder) {
      builder.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
        const contents = overlay.byAbsPath.get(path);
        if (contents === undefined) return undefined;
        return { contents, loader: path.endsWith(".tsx") ? "tsx" : "ts" };
      });
    },
  };
}

/**
 * Post-build overlay verification against the esbuild metafile of the
 * bundle actually built:
 * - modified class: every enumerated modified path must be covered by
 *   the HEAD overlay, and every loaded modified path must be one of
 *   them (manifest hashes are then corrected to the overlay hashes).
 *   A modified path not loaded by this graph is reported separately
 *   (e.g. Tab), never counted as covered-by-load and never a failure.
 * - newOnly class: added/untracked files have no HEAD version. If the
 *   old bundle actually loads one, the baseline is polluted by new code
 *   and verification fails. If it never loads one, that is the lawful
 *   oldAbsentNotLoaded disposition — recorded, not a coverage leak.
 * - single-file class (`old-head-single-file`): the one selected path
 *   MUST be consumed by the bundle (`selectedConsumed`); if it never
 *   enters the graph the "before" arm silently equals "after", so
 *   verification fails closed. `coverage.addedPaths` is empty in this
 *   mode, so worktree-identical newOnly files loaded in both arms are
 *   not counted as pollution.
 */
export function overlayBundleVerify(overlayRecord, buildInputs) {
  if (!overlayRecord) return null;
  const inputRels = new Set(
    (buildInputs ?? []).map((p) => {
      const abs = resolve(root, String(p));
      return abs.startsWith(root + "/") ? abs.slice(root.length + 1) : String(p);
    }),
  );
  const enumerated = new Set(overlayRecord.coverage?.enumeratedPaths ?? overlayRecord.files.map((f) => f.path));
  const covered = new Set(overlayRecord.files.map((f) => f.path));
  const addedPaths = new Set(overlayRecord.coverage?.addedPaths ?? (overlayRecord.newOnly ?? []).map((f) => f.path));
  const loadedModifiedUncovered = [...inputRels].filter((p) => enumerated.has(p) && !covered.has(p));
  const uncoveredDelta = [...new Set([...enumerated].filter((p) => !covered.has(p)).concat(loadedModifiedUncovered))];
  const loadedInBundle = overlayRecord.files.filter((f) => inputRels.has(f.path)).map((f) => f.path);
  const notLoadedInBundle = overlayRecord.files.filter((f) => !inputRels.has(f.path)).map((f) => f.path);
  const newOnlyLoadedInBundle = [...addedPaths].filter((p) => inputRels.has(p));
  const newOnlyOldAbsentNotLoaded = [...addedPaths].filter((p) => !inputRels.has(p));
  const singleFile = overlayRecord.mode === "old-head-single-file";
  const selectedPath = singleFile ? (overlayRecord.selected?.path ?? overlayRecord.files?.[0]?.path ?? null) : null;
  const selectedConsumed = singleFile ? selectedPath !== null && inputRels.has(selectedPath) : null;
  return {
    enumerated: enumerated.size,
    covered: covered.size,
    uncoveredDelta,
    loadedInBundle,
    loadedModifiedInBundle: loadedInBundle,
    notLoadedInBundle,
    newOnlyLoadedInBundle,
    newOnlyOldAbsentNotLoaded,
    selectedPath,
    selectedConsumed,
    pass: uncoveredDelta.length === 0 && newOnlyLoadedInBundle.length === 0 && selectedConsumed !== false,
  };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function git(args) {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function builtCssAsset() {
  const dir = join(root, "apps/desktop/out/renderer/assets");
  if (!existsSync(dir)) return null;
  const candidates = readdirSync(dir).filter((name) => /^index-.*\.css$/.test(name));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => statSync(join(dir, b)).size - statSync(join(dir, a)).size);
  const path = join(dir, candidates[0]);
  return {
    path: `apps/desktop/out/renderer/assets/${candidates[0]}`,
    bytes: statSync(path).size,
    sha256: sha256File(path),
    note: "built renderer CSS as shipped in out/renderer; may lag src/styles if the tree was not rebuilt (run pnpm build:js)",
  };
}

// Renderer harness modules extracted from heavy-session-renderer.tsx.
// One shared list feeds both the provenance seam hashes (SEAM_FILES) and
// the no-build sourceManifest fallback, so the two cannot drift apart;
// built runs additionally carry these paths via the esbuild metafile.
const RENDERER_MODULE_FILES = [
  "scripts/e2e/heavy-session-checks.ts",
  "scripts/e2e/heavy-session-events.ts",
  "scripts/e2e/heavy-session-finalize.ts",
  "scripts/e2e/heavy-session-records.ts",
  "scripts/e2e/heavy-session-sampler.ts",
  "scripts/e2e/heavy-session-surface.tsx",
  "scripts/e2e/heavy-session-visibility.ts",
];

const SEAM_FILES = [
  "scripts/e2e-heavy-session.mjs",
  "scripts/e2e/heavy-session-config.mjs",
  "scripts/e2e/heavy-session-producer.cjs",
  "scripts/e2e/heavy-session-fixture.ts",
  "scripts/e2e/heavy-session-renderer.tsx",
  ...RENDERER_MODULE_FILES,
  "scripts/e2e/heavy-session-recorder-model.mjs",
  "apps/desktop/src/stores/slices/events-slice.ts",
  "apps/desktop/src/stores/runtime/subagent-history-runtime.ts",
  "apps/desktop/src/lib/subagent-history.ts",
  "apps/desktop/src/lib/frame-batcher.ts",
  "apps/desktop/src/features/chat/transcript/ChatTranscript.tsx",
  "apps/desktop/src/components/SubagentDock.tsx",
];

/**
 * Workspace source manifest. Preferred source: the esbuild metafile inputs
 * of the actual bundle built for this run (low-entropy, generated from what
 * was really bundled — no hand-maintained dependency list can drift).
 * Harness files loaded outside esbuild (runner itself, producer.cjs required
 * by Electron main at runtime) and the built CSS identity are always added
 * explicitly. node_modules inputs are excluded (toolchain, not workspace
 * source); that exclusion is the stated bound of this manifest.
 */
function sourceManifest(buildInputs, overlayRecord = null) {
  const byPath = new Map();
  const add = (rel) => {
    if (!rel || byPath.has(rel)) return;
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    byPath.set(rel, { path: rel, sha256: sha256File(abs), bytes: statSync(abs).size });
  };
  if (Array.isArray(buildInputs)) {
    for (const input of buildInputs) {
      const abs = resolve(root, String(input));
      if (!abs.startsWith(root + "/")) continue;
      const rel = abs.slice(root.length + 1);
      if (rel.startsWith("node_modules/") || rel.includes("/node_modules/")) continue;
      add(rel);
    }
  }
  for (const rel of [
    "scripts/e2e-heavy-session.mjs",
    "scripts/e2e/heavy-session-config.mjs",
    "scripts/e2e/heavy-session-producer.cjs",
    "scripts/e2e/heavy-session-fixture.ts",
    ...RENDERER_MODULE_FILES,
    "scripts/heavy-session-failure-paths.test.mjs",
    "scripts/e2e/heavy-session-recorder-model.mjs",
    "scripts/heavy-session-recorder-model.test.mjs",
  ]) {
    add(rel);
  }
  const css = builtCssAsset();
  // Overlay correction: metafile lists worktree paths, but the bundle was
  // built from overlay contents for those paths — replace their entries so
  // the manifest never claims the worktree hash for an old-source bundle.
  if (overlayRecord) {
    for (const f of overlayRecord.files) {
      byPath.set(f.path, { path: f.path, sha256: f.sha256, bytes: f.bytes });
    }
  }
  if (css) byPath.set(css.path, { path: css.path, sha256: css.sha256, bytes: css.bytes });
  const overlayFlag = overlayRecord?.mode === "old-head-single-file" ? "--overlay-head-file" : "--overlay-head";
  const overlayNote = overlayRecord
    ? `; ${overlayRecord.files.length} paths corrected to ${overlayFlag} (git show HEAD:) hashes`
    : "";
  return {
    generatedFrom: (Array.isArray(buildInputs)
      ? "esbuild metafile inputs (workspace files only, node_modules excluded) + explicit harness/CSS entries"
      : "explicit harness entries only (no build performed, e.g. --check)") + overlayNote,
    fileCount: byPath.size,
    files: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function provenance() {
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain=v1", "--untracked-files=all"]);
  const dirty = status ? status.split("\n").filter(Boolean).slice(0, 200) : [];
  const sourceHashes = {};
  for (const rel of SEAM_FILES) {
    const path = join(root, rel);
    if (existsSync(path)) sourceHashes[rel] = sha256File(path);
  }
  return {
    testedSource: { head, branch: git(["branch", "--show-current"]), dirty },
    base: { head, note: "base is the checkout HEAD at run start; dirty entries above are the uncommitted delta actually tested" },
    sourceHashes,
    builtCss: builtCssAsset(),
  };
}

function percentileStats(values) {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
  const at = (p) => clean[Math.min(clean.length - 1, Math.max(0, Math.ceil(clean.length * p) - 1))];
  const round = (v) => Math.round(v * 10) / 10;
  return { count: clean.length, p50Ms: round(at(0.5)), p95Ms: round(at(0.95)), maxMs: round(clean[clean.length - 1]) };
}

export function evaluateBudgets(result) {
  const cardVisible = result?.renderer?.stages?.cardVisible;
  const cardObserved = cardVisible?.emittedToDomVisibleMs;
  const cardEffective = cardVisible?.emittedToEffectiveDomVisibleMs ?? cardObserved;
  const drainedAt = result?.renderer?.drainedAtWallMs;
  const offset = result?.calibration?.offsetMs ?? 0;
  const drainMs = drainedAt != null && result?.timing?.emitEndWallMs != null
    ? Math.round((drainedAt - offset - result.timing.emitEndWallMs) * 10) / 10
    : null;
  // Benchmark finalize cost (informational, NEVER gated): main finalAck
  // minus terminal emit spans the renderer's whole finalize phase — drain
  // settle poll, 3 rAF, bounded DOM catch-up, full-history reduction and
  // per-segment/snapshot/child checks, plus ack transport. It is not
  // terminal UI latency; the old budget entry named terminalFinalMs is gone.
  const finalizationRoundTripMs = result?.timing?.finalAckWallMs != null && result?.timing?.terminalEmittedWallMs != null
    ? result.timing.finalAckWallMs - result.timing.terminalEmittedWallMs
    : null;
  // Real terminal UI gate (500ms, original value): MEASURED only from the
  // recorder's validated terminal-ui-evidence/v1 (first React commit
  // consuming post-agent_end idle state). NOTMEASURED/missing evidence is
  // inconclusive — handler receipt, drain settle, or final-ack arrival
  // never substitute.
  const terminalUiSummary = result?.renderer?.terminalUi ?? result?.renderer?.stages?.terminalUi ?? null;
  const terminalUiMeasured = terminalUiSummary?.status === "MEASURED" && Number.isFinite(terminalUiSummary?.emittedToUiCommitMs);
  const terminalUiMs = terminalUiMeasured ? terminalUiSummary.emittedToUiCommitMs : null;
  const entry = (value, budget, extra = {}) => {
    const v = value ?? null;
    const status = v == null ? "inconclusive" : v <= budget ? "pass" : "fail";
    return { valueMs: v, budgetMs: budget, pass: status === "pass" ? true : status === "fail" ? false : null, status, provisional: true, ...extra };
  };
  // Card DOM-visible gate is fail-closed on coverage: the p95 is only a proven
  // pass when every eligible event is accounted for (observed, or covered by
  // a provable later same-entity observation). Uncovered eligible events, a
  // missing denominator, or zero eligible events make the entry inconclusive
  // (assert mode exits non-zero) — never a conditional-sample green. The
  // reported value is the effective-basis p95; the observed-only p95 is kept
  // for baseline common-basis comparison.
  const eligible = cardVisible?.domEligible ?? null;
  const uncovered = cardVisible?.domUncovered ?? null;
  // Single eligibility truth lives in the recorder model: rows proven
  // not-exposed at their first post-publish UI commit are already excluded
  // from `domUncovered` there (counted in domHistoryWindowExempt for
  // audit). The evaluator does NOT subtract anything itself — no second
  // eligibility computation. Default mode: exempt always 0.
  const historyWindowExempt = cardVisible?.domHistoryWindowExempt ?? 0;
  const coverageKnown = eligible !== null && uncovered !== null;
  const coverageComplete = coverageKnown && eligible > 0 && uncovered === 0;
  const cardValue = cardEffective?.p95Ms ?? null;
  const cardEntry = entry(coverageComplete ? cardValue : null, BUDGETS.cardDomVisibleP95Ms, {
    basis: "effective (observed + superseded conservative bounds); pass requires complete coverage",
    eligible,
    observed: cardVisible?.domObserved ?? null,
    supersededCovered: cardVisible?.domSupersededCovered ?? null,
    uncovered,
    historyWindowExempt,
    observedOnlyP95Ms: cardObserved?.p95Ms ?? null,
    effectiveP95Ms: cardValue,
    coverage: coverageKnown ? (eligible === 0 ? null : (eligible - uncovered) / eligible) : null,
  });
  return {
    cardDomVisibleP95: cardEntry,
    terminalUi: entry(terminalUiMs, BUDGETS.terminalUiMs, {
      basis: "emitted->first React commit consuming post-agent_end idle state (terminal-ui-evidence/v1); handler receipt/drain/final ack never substitute",
      emittedToHandlerMs: terminalUiSummary?.emittedToHandlerMs ?? null,
      emittedToTerminalStoreMs: terminalUiSummary?.emittedToTerminalStoreMs ?? null,
      evidenceStatus: terminalUiSummary?.status ?? "NOTMEASURED",
    }),
    // Informational only: excluded from gating by exitCodeFor (gated:false).
    finalizationRoundTrip: { valueMs: finalizationRoundTripMs, budgetMs: null, pass: null, status: finalizationRoundTripMs == null ? "inconclusive" : "informational", provisional: true, gated: false },
    drain: entry(drainMs, BUDGETS.drainMs),
  };
}

const MAIN_TEMPLATE = String.raw`
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const CONFIG = /*__CONFIG__*/null;
const PRODUCER_PATH = /*__PRODUCER__*/"";
const { createProducer } = require(PRODUCER_PATH);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.setPath("userData", path.join(__dirname, "profile"));
// Precise JS heap reporting for the renderer's existing 1Hz
// performance.memory samples: without this switch Chromium quantizes
// usedJSHeapSize (observed constant 131000000 over 872 samples), which the
// recorder reports NOTMEASURED. Must be appended before app ready / any
// renderer creation. Harness-only; no expose-gc, no forced GC, no
// production debugger. Whether it actually yields varying values is
// proven per run by the recorder summary, not assumed from the flag.
app.commandLine.appendSwitch("enable-precise-memory-info");

// Non-interactive failure exit: never surface an Electron error dialog.
// Any main-process throw becomes a structured stderr/result line + exit(1),
// so the runner records a correctness failure and reaps the child.
let failureExited = false;
function failExit(kind, error) {
  if (failureExited) return;
  failureExited = true;
  const detail = String(error?.stack ?? error);
  console.error("HEAVY_SESSION_MAIN_FAILURE " + kind + " " + detail);
  console.log("HEAVY_SESSION_RESULT " + JSON.stringify({ ok: false, failures: ["main " + kind + ": " + detail] }));
  app.exit(1);
}
process.on("uncaughtException", (error) => failExit("uncaughtException", error));
process.on("unhandledRejection", (error) => failExit("unhandledRejection", error));

let win = null;
let readyResolve = null, readyReject = null;
let finalResolve = null;
const calibrationWaiters = new Map();
const probeWaiters = new Map();
const queueSamples = [];
let emittedCount = 0;
// Payloads actually sent (rotation boundary payloads carry reserved seqs,
// so seq != send ordinal; drain accounting uses sentCount in rotation mode).
let sentCount = 0;
let emittedWalls = [];
const inputProbes = [];

function sendControl(obj) { win.webContents.send("heavy-session:control", obj); }
// Diagnostic-only CPU profiles (default OFF; env-gated). When
// HEAVY_SESSION_PROFILE_PATH is set, sampling Profiler (5ms) runs in both
// the renderer (CDP via webContents.debugger) and this main process
// (node:inspector) across the emit->finalAck window, then writes one JSON
// {renderer, main, errors} to that path. Diagnostic runs are NOT mixed
// with measurement timings; with the env unset this code is inert.
const PROFILE_PATH = process.env.HEAVY_SESSION_PROFILE_PATH || "";
let profileState = null;
async function startDiagnosticProfiles() {
  if (!PROFILE_PATH) return;
  profileState = { renderer: null, main: null, errors: [] };
  try {
    const dbg = win.webContents.debugger;
    await dbg.attach("1.3");
    await dbg.sendCommand("Profiler.enable");
    await dbg.sendCommand("Profiler.setSamplingInterval", { interval: 5000 });
    await dbg.sendCommand("Profiler.start");
    profileState.renderer = dbg;
  } catch (e) { profileState.errors.push("renderer start: " + String(e && e.stack || e)); }
  try {
    const inspector = require("node:inspector");
    const session = new inspector.Session();
    session.connect();
    await new Promise((res, rej) => session.post("Profiler.enable", (err) => err ? rej(err) : res()));
    await new Promise((res, rej) => session.post("Profiler.setSamplingInterval", { interval: 5000 }, (err) => err ? rej(err) : res()));
    session.post("Profiler.start", () => {});
    profileState.main = session;
  } catch (e) { profileState.errors.push("main start: " + String(e && e.stack || e)); }
}
async function stopDiagnosticProfiles(label) {
  if (!profileState) return;
  const out = { label: label, intervalMicros: 5000, errors: profileState.errors, renderer: null, main: null };
  try {
    if (profileState.renderer) {
      const r = await profileState.renderer.sendCommand("Profiler.stop");
      out.renderer = r && r.profile ? r.profile : null;
      try { await profileState.renderer.detach(); } catch (e) {}
    }
  } catch (e) { out.errors.push("renderer stop: " + String(e && e.stack || e)); }
  try {
    if (profileState.main) {
      out.main = await new Promise((res, rej) => profileState.main.post("Profiler.stop", (err, params) => err ? rej(err) : res(params && params.profile)));
      try { profileState.main.disconnect(); } catch (e) {}
    }
  } catch (e) { out.errors.push("main stop: " + String(e && e.stack || e)); }
  try { fs.writeFileSync(PROFILE_PATH, JSON.stringify(out)); } catch (e) { out.errors.push("write: " + String(e && e.stack || e)); }
  profileState = null;
}

ipcMain.on("heavy-session:ack", (event, payload) => {
  if (!win || event.sender !== win.webContents) return;
  if (payload.type === "ready" && readyResolve) { const r = readyResolve; readyResolve = null; r(payload); }
  else if (payload.type === "calibration") {
    const w = calibrationWaiters.get(payload.pingId);
    if (w) { calibrationWaiters.delete(payload.pingId); w(payload); }
  } else if (payload.type === "heartbeat") {
    const atWall = Date.now();
    const oldestSeq = payload.handledSeq + 1;
    queueSamples.push({
      atWallMs: atWall,
      handledSeq: payload.handledSeq,
      receivedCount: payload.receivedCount,
      emittedAtReceipt: emittedCount,
      depthBySeq: Math.max(0, emittedCount - payload.handledSeq),
      oldestAgeMs: emittedWalls[oldestSeq] != null ? atWall - emittedWalls[oldestSeq] : 0,
    });
  } else if (payload.type === "input-probe") {
    inputProbes.push({ ...payload, ackWallMs: Date.now() });
    const w = probeWaiters.get(payload.probeId);
    if (w) { probeWaiters.delete(payload.probeId); w(payload); }
  } else if (payload.type === "final" && finalResolve) {
    const r = finalResolve; finalResolve = null; r(payload);
  }
});

function waitFor(map, key, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { map.delete(key); reject(new Error(label + " timeout after " + timeoutMs + "ms")); }, timeoutMs);
    map.set(key, (payload) => { clearTimeout(timer); resolve(payload); });
  });
}

function inputProbe(id, timeoutMs) {
  const sentWall = Date.now();
  sendControl({ type: "input-probe", probeId: id, sentWallMs: sentWall });
  return waitFor(probeWaiters, id, timeoutMs, "input-probe " + id).then((ack) => ({ id, sentWallMs: sentWall, ...ack }));
}

async function run() {
  win = new BrowserWindow({
    show: false,
    width: CONFIG.viewport.width,
    height: CONFIG.viewport.height,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.on("console-message", (event) => console.error("[renderer] " + event.message));
  // Harness-only failure-path probes (see heavy-session-failure-paths.test.mjs).
  // Default "none" keeps production-path behavior identical to baseline.
  if (CONFIG.fault === "unhandled-rejection") {
    setTimeout(() => { Promise.reject(new Error("injected fault: unhandled rejection")); }, 50);
  }
  await win.loadFile(path.join(__dirname, "index.html"));
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve; readyReject = reject;
    setTimeout(() => { if (readyResolve) { readyResolve = null; reject(new Error("renderer ready timeout")); } }, CONFIG.startupTimeoutMs);
  });
  if (CONFIG.fault === "hang-ready") {
    // Start the ready clock, then withhold __HEAVY_CONFIG__ past the timeout:
    // the ready promise rejects and run() fails structured (exit 1) instead
    // of hanging the runner. (A rejection surfacing via the global handler
    // during the sleep is the same structured exit.)
    await sleep(CONFIG.startupTimeoutMs + 10_000);
  }
  await win.webContents.executeJavaScript("window.__HEAVY_CONFIG__ = " + JSON.stringify(CONFIG.renderer) + "; true");
  const ready = await readyPromise;

  // Clock calibration: 7 pings; offset = median(rendererWall - mainWall).
  const offsets = [];
  for (let i = 0; i < 7; i += 1) {
    const pingId = "cal-" + i;
    const mainWallMs = Date.now();
    sendControl({ type: "calibration", pingId, mainWallMs });
    const ack = await waitFor(calibrationWaiters, pingId, 15_000, "calibration");
    offsets.push(ack.rendererWallMs - mainWallMs);
    if (i < 6) await sleep(50);
  }
  offsets.sort((a, b) => a - b);
  const offsetMs = offsets[Math.floor(offsets.length / 2)];

  const producer = createProducer(CONFIG, { sessionId: ready.sessionId, tailId: ready.tailId, chains: ready.chains });

  const probes = [];
  try { probes.push(await inputProbe("pre", 30_000)); } catch (e) { probes.push({ id: "pre", error: String(e) }); }

  await startDiagnosticProfiles();
  emittedWalls = [0];
  const emitStartWallMs = Date.now();
  await new Promise((resolve, reject) => {
    let midProbeSent = false;
    const timer = setInterval(() => {
     try {
      if (CONFIG.fault === "interval-throw") throw new Error("injected fault: interval throw");
      const now = Date.now();
      const elapsed = now - emitStartWallMs;
      const due = Math.floor((CONFIG.rate * elapsed) / 1000) - sentCount;
      const remaining = CONFIG.events - sentCount;
      const burst = Math.max(0, Math.min(due, remaining, 100));
      for (let i = 0; i < burst; i += 1) {
        const payload = producer.next();
        payload.emittedWallMs = Date.now();
        emittedWalls[payload.seq] = payload.emittedWallMs;
        sentCount += 1;
        emittedCount = payload.seq;
        // Harness-only F2 fault injections (default "none" = production path
        // unchanged). Dropped seqs still count as emitted so drain accounting
        // stays honest; the renderer's final store checks must catch them.
        if (CONFIG.fault === "drop-child-end" && payload.kind === "child-end") continue;
        if (CONFIG.fault === "drop-hs-snapshot" && payload.kind === "task-snapshot" && String(payload.rowId).includes("-hs-task-")) continue;
        if (CONFIG.fault === "corrupt-child-usage" && payload.kind === "child-end" && payload.envelope?.event?.message?.usage) {
          payload.envelope.event.message.usage.inputTokens += 999999;
        }
        win.webContents.send("heavy-session:event", payload);
      }
      if (!midProbeSent && sentCount >= Math.floor(CONFIG.events / 2)) {
        midProbeSent = true;
        inputProbe("mid", 60_000).then((p) => probes.push(p), (e) => probes.push({ id: "mid", error: String(e) }));
      }
      if (sentCount >= CONFIG.events || (CONFIG.durationMs > 0 && elapsed >= CONFIG.durationMs)) {
        clearInterval(timer);
        resolve();
      }
     } catch (error) {
        clearInterval(timer);
        reject(error);
      }
    }, 10);
  });
  const emitEndWallMs = Date.now();

  // Rotation mode: complete the open segment and drain any queued
  // boundary payloads before the terminal so stop/drain never loses a
  // boundary. Default mode: both calls are no-ops (byte-identical stream).
  producer.beginFinish?.();
  let drainedPayload;
  while ((drainedPayload = producer.drainPending?.()) !== null && drainedPayload !== undefined) {
    drainedPayload.emittedWallMs = Date.now();
    emittedWalls[drainedPayload.seq] = drainedPayload.emittedWallMs;
    sentCount += 1;
    win.webContents.send("heavy-session:event", drainedPayload);
  }
  const term = producer.terminal();
  term.emittedWallMs = Date.now();
  const terminalEmittedWallMs = term.emittedWallMs;
  win.webContents.send("heavy-session:event", term);

  const expected = producer.expectedFinalState();
  // Default mode: producer.events counts only loop payloads; the runner
  // fixes it to CONFIG.events (duration-capped runs may emit fewer).
  // Rotation mode: boundary payloads are part of the seq stream, so the
  // producer's own count (all sent payloads) is authoritative.
  if (!expected.rotation?.enabled) expected.events = CONFIG.events;
  expected.wallOffsetMs = offsetMs;
  const finalPromise = new Promise((resolve) => { finalResolve = resolve; });
  const finalizeSentWallMs = Date.now();
  sendControl({ type: "finalize", expected });
  const finalAck = await Promise.race([
    finalPromise,
    sleep(CONFIG.drainTimeoutMs + 60_000).then(() => { throw new Error("final ack timeout"); }),
  ]);
  const finalAckWallMs = Date.now();
  await stopDiagnosticProfiles("emit->finalAck");

  try { probes.push(await inputProbe("post", 30_000)); } catch (e) { probes.push({ id: "post", error: String(e) }); }

  let screenshot = null;
  try {
    const image = await win.webContents.capturePage();
    fs.mkdirSync(path.dirname(CONFIG.screenshotPath), { recursive: true });
    fs.writeFileSync(CONFIG.screenshotPath, image.toPNG());
    screenshot = { path: CONFIG.screenshotPath, bytes: fs.statSync(CONFIG.screenshotPath).size, kind: "capturePage PNG of final DOM state (paint proxy evidence, not a paint proof)" };
  } catch (error) {
    screenshot = { error: String(error?.stack ?? error) };
  }

  let processMemory = null;
  try { processMemory = await win.webContents.getProcessMemoryInfo(); } catch {}

  const result = {
    ok: Boolean(finalAck.result?.ok),
    failures: finalAck.result?.failures ?? ["no final result"],
    producer: { counts: expected.counts, expectedEvents: CONFIG.events, emittedCount, sentCount, seq: producer.seq, rotation: expected.rotation ?? null, mainMessages: expected.mainMessages ?? null, targetPool: expected.targetPool ?? null },
    calibration: {
      offsetMs,
      samplesMs: offsets,
      spreadMs: offsets.length ? offsets[offsets.length - 1] - offsets[0] : null,
      note: "same-host Date.now() offset; emitted->handler splits subtract this offset",
    },
    queue: {
      samples: queueSamples.length,
      maxDepthBySeq: queueSamples.reduce((m, s) => Math.max(m, s.depthBySeq), 0),
      maxOldestAgeMs: queueSamples.reduce((m, s) => Math.max(m, s.oldestAgeMs), 0),
      samplesTail: queueSamples.slice(-5),
    },
    inputProbes: probes,
    screenshot,
    processMemory,
    timing: { emitStartWallMs, emitEndWallMs, terminalEmittedWallMs, finalizeSentWallMs, finalAckWallMs },
    fixtureStats: ready.fixtureStats,
    cachedHistoryBaseline: ready.cachedHistoryBaseline ?? null,
    mountedRowsAtReady: ready.mountedRowsAtReady,
    environment: { ...ready.environment, electron: process.versions.electron ?? null, node: process.versions.node },
    renderer: finalAck.result,
  };
  // Result transport: rotation/long runs produce multi-MB results whose
  // single stdout line was truncated by app.quit() before the pipe drained
  // (observed at ~852KB). Write the full result to a file beside main.cjs
  // and print a short marker; the runner reads the file. Small results
  // keep the legacy stdout line as fallback when the write fails.
  try {
    const resultFile = path.join(__dirname, "heavy-session-result.json");
    fs.writeFileSync(resultFile, JSON.stringify(result));
    console.log("HEAVY_SESSION_RESULT_FILE " + resultFile);
  } catch (writeError) {
    console.log("HEAVY_SESSION_RESULT " + JSON.stringify(result));
  }
  app.quit();
}

app.whenReady().then(() => {
  const watchdogMs = CONFIG.startupTimeoutMs + CONFIG.durationMs + Math.ceil((CONFIG.events / Math.max(1, CONFIG.rate)) * 1000) + CONFIG.drainTimeoutMs + 180_000;
  setTimeout(() => {
    console.log("HEAVY_SESSION_RESULT " + JSON.stringify({ ok: false, failures: ["main watchdog timeout after " + watchdogMs + "ms"] }));
    app.exit(2);
  }, watchdogMs).unref?.();
  run().catch(async (error) => {
    try { await stopDiagnosticProfiles("error"); } catch (e) {}
    console.log("HEAVY_SESSION_RESULT " + JSON.stringify({ ok: false, failures: ["main threw: " + String(error?.stack ?? error)] }));
    app.exit(1);
  });
});
`;

const PRELOAD = String.raw`
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("heavyProducer", {
  onEvent: (cb) => ipcRenderer.on("heavy-session:event", (_e, payload) => cb(payload)),
  onControl: (cb) => ipcRenderer.on("heavy-session:control", (_e, payload) => cb(payload)),
  ack: (payload) => ipcRenderer.send("heavy-session:ack", payload),
});
`;

export const FAULTS = ["none", "interval-throw", "unhandled-rejection", "hang-ready", "drop-child-end", "corrupt-child-usage", "drop-hs-snapshot"];

/**
 * Pure exit-code decision: 1 correctness, 2 asserted budget failure OR
 * inconclusive budget (fail-closed: an asserted gate with unproven DOM
 * coverage must not pass), else 0. Measurement mode (assertBudgets=false)
 * preserves over-budget/inconclusive data with exit 0 when correctness OK.
 */
export function exitCodeFor({ ok, budgetEvaluation, assertBudgets }) {
  if (!ok) return 1;
  const budgetFail = budgetEvaluation
    ? Object.values(budgetEvaluation).filter((b) => b.gated !== false).some((b) => b.pass === false || b.pass === null || b.status === "inconclusive")
    : false;
  return assertBudgets && budgetFail ? 2 : 0;
}

/**
 * Producer probe for --check: constructs the real producer with the resolved
 * config and a minimal fixture meta, generates a few events plus the
 * terminal, and validates seq/shape — all before any Electron window opens.
 * Throws (caught by --check) on malformed producer config.
 */
function producerProbe(config, fault) {
  if (!FAULTS.includes(fault)) {
    throw new Error(`--inject-fault must be one of ${FAULTS.join("|")}, got "${fault}"`);
  }
  const { createProducer } = require(join(root, "scripts/e2e/heavy-session-producer.cjs"));
  // Probe fixture mirrors the requested fixed pool size (target mode
  // validates N <= chains); default mode keeps the single legacy chain.
  const probeChainCount = Math.max(1, Math.min(Number(config.targetDispatches) || 0, 1000) || 1);
  const probeChains = Array.from({ length: probeChainCount }, (_, i) => ({
    root: `probe-root-${i}`,
    latestCallId: `probe-call-${i}`,
    latestDelegation: `probe-delegation-${i}`,
    latestDescription: `probe description ${i}`,
  }));
  const producer = createProducer(config, {
    sessionId: config.sessionId,
    tailId: config.tailId,
    chains: probeChains,
  });
  const kinds = [];
  for (let i = 0; i < 4; i += 1) {
    const payload = producer.next();
    if (payload.seq !== i + 1 || !payload.envelope?.event?.type) {
      throw new Error(`producer probe: malformed payload at seq ${payload.seq}`);
    }
    kinds.push(payload.kind);
  }
  // Rotation mode: finish boundaries drain before the terminal (seqs stay
  // consecutive); default mode drains nothing, keeping seq 5 / events 4.
  producer.beginFinish?.();
  let drained;
  while ((drained = producer.drainPending?.()) !== null && drained !== undefined) kinds.push(drained.kind);
  const term = producer.terminal();
  if (term.kind !== "terminal" || term.seq !== producer.seq) {
    throw new Error(`producer probe: malformed terminal ${JSON.stringify(term)}`);
  }
  const expected = producer.expectedFinalState();
  if (expected.events !== term.seq - 1) {
    throw new Error(`producer probe: expectedFinalState.events=${expected.events}, want ${term.seq - 1}`);
  }
  return { ok: true, kinds, terminalSeq: term.seq };
}

async function main() {
  const argv = process.argv.slice(2);
  let config;
  try {
    config = resolveConfig(argv);
  } catch (error) {
    console.error(`HEAVY_SESSION_CHECK ${JSON.stringify({ ok: false, error: String(error?.stack ?? error) })}`);
    process.exitCode = 1;
    return;
  }
  const faultAt = argv.indexOf("--inject-fault");
  const fault = faultAt >= 0 ? String(argv[faultAt + 1] ?? "") : "none";
  let overlaySelection = { mode: "none" };
  let overlayLabel = "--overlay-head";
  let overlay = null;
  let overlayError = null;
  try {
    overlaySelection = parseOverlaySelection(argv);
  } catch (error) {
    overlayError = String(error?.stack ?? error);
    overlayLabel = argv.includes("--overlay-head-file") ? "--overlay-head-file" : "--overlay-head";
  }
  if (overlayError === null && overlaySelection.mode !== "none") {
    overlayLabel = overlaySelection.mode === "single-file" ? "--overlay-head-file" : "--overlay-head";
    try {
      overlay = buildOldHeadOverlay(overlaySelection);
    } catch (error) {
      overlayError = String(error?.stack ?? error);
    }
  }
  const overlayRecord = overlay?.record ?? null;

  const prov = provenance();
  const electronOk = existsSync(electronBinary);
  const css = prov.builtCss;
  let probe = null;
  let probeError = null;
  try {
    probe = producerProbe(config, fault);
  } catch (error) {
    probeError = String(error?.stack ?? error);
  }
  const checks = {
    config: true,
    producerProbe: probe,
    producerProbeError: probeError,
    electronBinary: electronOk ? electronBinary : null,
    builtCss: css,
    esbuild: Boolean(build),
    sourceOverlay: overlayRecord,
    sourceOverlayError: overlayError,
  };

  if (config.check) {
    const ok = electronOk && Boolean(css) && probe !== null && overlayError === null;
    console.log(`HEAVY_SESSION_CHECK ${JSON.stringify({ ok, checks, config, fault, budgets: BUDGETS, clocks: CLOCKS, provenance: prov, sourceManifest: sourceManifest(null, overlayRecord), sourceOverlay: overlayRecord })}`);
    process.exitCode = ok ? 0 : 1;
    return;
  }
  assert(probe !== null, `producer probe failed before window open: ${probeError}`);
  assert(overlayError === null, `${overlayLabel} failed before window open: ${overlayError}`);
  assert(electronOk, `electron binary missing: ${electronBinary}`);
  assert(css, "built renderer CSS missing under apps/desktop/out/renderer/assets; run pnpm build:js first");

  const scratch = process.env.PI_SCRATCH_DIR || tmpdir();
  const temp = mkdtempSync(join(scratch, "pi-heavy-session-"));
  const screenshotPath = config.screenshotPath
    ? resolve(config.screenshotPath)
    : join(scratch, `heavy-session-${config.mode}-${config.seed}-${Date.now()}.png`);
  const jsonPath = config.jsonPath ? resolve(config.jsonPath) : null;

  const writeJson = (result) => {
    if (!jsonPath) return;
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
  };

  let buildManifest = sourceManifest(null, overlayRecord);
  let overlayBundleCheck = null;
  let bundleSha256 = null;
  try {
    let buildResult;
    try {
      buildResult = await build({
        entryPoints: [join(root, "scripts/e2e/heavy-session-renderer.tsx")],
        outfile: join(temp, "renderer.js"),
        bundle: true,
        platform: "browser",
        format: "iife",
        metafile: true,
        jsx: "automatic",
        define: {
          "process.env.NODE_ENV": '"production"',
          "import.meta.env": '{"DEV":false,"MODE":"production"}',
        },
        loader: { ".css": "empty" },
        alias: {
          "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
          react: join(root, "apps/desktop/node_modules/react"),
          "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        },
        nodePaths: [join(root, "apps/desktop/node_modules")],
        plugins: overlay ? [oldHeadOverlayPlugin(overlay), instrumentation] : [instrumentation],
      });
    } catch (buildError) {
      // Build failure still leaves a minimal machine-readable result (no
      // secrets: error stack + config/fault context only) instead of a
      // bare stderr line, so provenance stays explainable.
      const buildFailure = {
        ok: false,
        stage: "build",
        failures: [String(buildError?.stack ?? buildError)],
        error: String(buildError?.stack ?? buildError),
        fault,
        tempProfileDir: temp,
        config,
        budgets: BUDGETS,
        clocks: CLOCKS,
        correctness: { ok: false, failures: [String(buildError?.stack ?? buildError)] },
        testedSource: prov.testedSource,
        base: prov.base,
        sourceHashes: prov.sourceHashes,
        builtCss: prov.builtCss,
        sourceManifest: sourceManifest(null, overlayRecord),
        sourceOverlay: overlayRecord,
        overlayBundleCheck,
        bundleSha256: null,
      };
      writeJson(buildFailure);
      console.error(`HEAVY_SESSION ${JSON.stringify({ ok: false, stage: "build", fault, failures: buildFailure.failures, jsonPath })}`);
      process.exitCode = 1;
      return;
    }
    buildManifest = sourceManifest(Object.keys(buildResult.metafile.inputs), overlayRecord);
    overlayBundleCheck = overlayBundleVerify(overlayRecord, Object.keys(buildResult.metafile.inputs));
    if (overlayBundleCheck && !overlayBundleCheck.pass) {
      const overlayFailure = {
        ok: false,
        stage: "overlay-verify",
        failures: [`overlay coverage mismatch: ${JSON.stringify(overlayBundleCheck)}`],
        fault,
        tempProfileDir: temp,
        config,
        budgets: BUDGETS,
        clocks: CLOCKS,
        correctness: { ok: false, failures: [`overlay coverage mismatch: ${JSON.stringify(overlayBundleCheck)}`] },
        testedSource: prov.testedSource,
        base: prov.base,
        sourceHashes: prov.sourceHashes,
        builtCss: prov.builtCss,
        sourceManifest: buildManifest,
        sourceOverlay: overlayRecord,
        overlayBundleCheck,
        bundleSha256: null,
      };
      writeJson(overlayFailure);
      console.error(`HEAVY_SESSION ${JSON.stringify({ ok: false, stage: "overlay-verify", fault, failures: overlayFailure.failures, jsonPath })}`);
      process.exitCode = 1;
      return;
    }
    bundleSha256 = sha256File(join(temp, "renderer.js"));

    // Profile evidence fix (runner artifact only): when the operator asked
    // for a CPU profile, also preserve the EXACT renderer bundle that ran
    // (copied from this build, never rebuilt/relabelled) beside the profile
    // file and record path/hash/bytes in the result manifest. Without a
    // profile request nothing extra is saved. Old profiles with no bundle
    // keep their anonymous hotspots Unknown — nothing is backfilled.
    let profileBundle = null;
    const profilePathEnv = process.env.HEAVY_SESSION_PROFILE_PATH || "";
    if (profilePathEnv) {
      const bundleCopyPath = `${resolve(profilePathEnv)}.renderer-bundle.js`;
      mkdirSync(dirname(bundleCopyPath), { recursive: true });
      copyFileSync(join(temp, "renderer.js"), bundleCopyPath);
      profileBundle = {
        path: bundleCopyPath,
        sha256: sha256File(bundleCopyPath),
        bytes: statSync(bundleCopyPath).size,
        note: "exact renderer bundle built for this run (copy of the temp renderer.js actually executed); verify sha256 === bundleSha256",
      };
    }

    const cssUrl = pathToFileURL(join(root, css.path)).href;
    writeFileSync(
      join(temp, "index.html"),
      `<!doctype html><meta charset="utf-8"><title>Heavy session benchmark</title>` +
        `<style>html,body{margin:0;height:100%;font-family:system-ui}</style>` +
        `<link rel="stylesheet" href="${cssUrl}">` +
        `<div id="root"></div><script src="renderer.js"></script>`,
    );
    writeFileSync(join(temp, "preload.cjs"), PRELOAD);
    const rendererConfig = {
      sessionId: config.sessionId,
      tailId: config.tailId,
      historyRows: config.historyRows,
      dispatches: config.dispatches,
      cachedTabs: config.cachedTabs,
      bodyBytes: config.bodyBytes,
      concurrency: config.concurrency,
      seed: config.seed,
      mainMessageDeltas: config.mainMessageDeltas,
      drainTimeoutMs: config.drainTimeoutMs,
    };
    const mainConfig = {
      viewport: config.viewport,
      targetDispatches: config.targetDispatches,
      cachedTabs: config.cachedTabs,
      mix: config.mix,
      seed: config.seed,
      deltaBytes: config.deltaBytes,
      mainMessageDeltas: config.mainMessageDeltas,
      concurrency: config.concurrency,
      rate: config.rate,
      durationMs: config.durationMs,
      events: config.events,
      drainTimeoutMs: config.drainTimeoutMs,
      startupTimeoutMs: config.startupTimeoutMs,
      fault,
      screenshotPath,
      renderer: rendererConfig,
    };
    const mainSource = MAIN_TEMPLATE
      .replace("/*__CONFIG__*/null", JSON.stringify(mainConfig))
      .replace("/*__PRODUCER__*/\"\"", JSON.stringify(join(root, "scripts/e2e/heavy-session-producer.cjs")));
    writeFileSync(join(temp, "main.cjs"), mainSource);

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });
    const overallTimeoutMs =
      config.startupTimeoutMs + config.durationMs +
      Math.ceil((config.events / Math.max(1, config.rate)) * 1000) +
      config.drainTimeoutMs + 300_000;
    const killer = setTimeout(() => child.kill("SIGKILL"), overallTimeoutMs);
    let code;
    try {
      code = await new Promise((resolvePromise, reject) => {
        child.once("error", reject);
        child.once("close", resolvePromise);
      });
    } finally {
      clearTimeout(killer);
    }

    const outputLines = output.split(/\r?\n/);
    const resultFileLine = outputLines.find((entry) => entry.startsWith("HEAVY_SESSION_RESULT_FILE "));
    const line = outputLines.find((entry) => entry.startsWith("HEAVY_SESSION_RESULT "));
    if (!line && !resultFileLine) {
      // Structured failure, never a bare "no result line": the JSON file (when
      // requested) and the summary line both carry the child exit code, the
      // fault/config context, and the tail of child stdout+stderr.
      const childOutputTail = output.slice(-4000);
      const failure = {
        ok: false,
        failures: [`electron main produced no result (exit=${code})`, childOutputTail],
        childExitCode: code,
        childOutputTail,
        fault,
        tempProfileDir: temp,
        config,
        budgets: BUDGETS,
        clocks: CLOCKS,
        correctness: { ok: false, failures: [`electron main produced no result (exit=${code})`] },
        sourceManifest: buildManifest,
        sourceOverlay: overlayRecord,
        overlayBundleCheck,
        bundleSha256,
        ...prov,
      };
      writeJson(failure);
      console.error(
        `HEAVY_SESSION ${JSON.stringify({ ok: false, reason: "no result line", exit: code, fault, failures: failure.failures, jsonPath })}`,
      );
      process.exitCode = 1;
      return;
    }
    // Prefer the file transport (multi-MB rotation results); fall back to
    // the legacy stdout line. Parse failures stay fatal/structured.
    const result = resultFileLine
      ? JSON.parse(readFileSync(resultFileLine.slice("HEAVY_SESSION_RESULT_FILE ".length).trim(), "utf8"))
      : JSON.parse(line.slice("HEAVY_SESSION_RESULT ".length));
    result.config = config;
    result.budgets = BUDGETS;
    result.clocks = CLOCKS;
    result.testedSource = prov.testedSource;
    result.base = prov.base;
    result.sourceHashes = prov.sourceHashes;
    result.sourceOverlay = overlayRecord;
    result.overlayBundleCheck = overlayBundleCheck;
    result.bundleSha256 = bundleSha256;
    result.profileBundle = profileBundle;
    result.sourceManifest = buildManifest;
    result.builtCss = prov.builtCss;
    result.runnerEnvironment = {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: (await import("node:os")).cpus()?.[0]?.model ?? null,
      totalMemBytes: (await import("node:os")).totalmem(),
      electronBinary,
      scratchDir: scratch,
      tempProfileDir: temp,
      note: "isolated temp Electron profile under scratch; no running Desktop instance, no host-core, no provider",
    };
    const measuredLabel = labelForMeasuredFixture(result.fixtureStats);
    result.loadLabel = {
      presetLabel: config.label,
      measuredLabel,
      label: measuredLabel !== "custom" ? measuredLabel : config.label,
      honestyNote:
        measuredLabel === "L3-rows"
          ? "Rows/dispatches at exemplar scale but fixture bytes are far below the ~300MB exemplar; this is L3-rows, not full L3. See fixtureStats.fixtureJsonBytes."
          : "Label derived from measured fixture stats (labelForMeasuredFixture).",
    };
    result.queueStats = result.queue
      ? {
          depthSamples: result.queue.samples,
          maxDepthBySeq: result.queue.maxDepthBySeq,
          maxOldestAgeMs: result.queue.maxOldestAgeMs,
        }
      : null;
    result.budgetEvaluation = evaluateBudgets(result);
    result.correctness = {
      ok: Boolean(result.ok),
      failures: result.failures ?? [],
      note: "correctness is evaluated separately from budgetEvaluation; measurement mode preserves over-budget data",
    };
    writeJson(result);

    const budgetFail = Object.values(result.budgetEvaluation).filter((b) => b.gated !== false).some((b) => b.pass === false || b.pass === null);
    console.log(
      `HEAVY_SESSION ${JSON.stringify({
        ok: result.ok,
        label: result.loadLabel.label,
        mode: config.mode,
        events: result.producer?.expectedEvents ?? null,
        cardDomVisibleP95Ms: result.budgetEvaluation.cardDomVisibleP95.valueMs,
        terminalUiMs: result.budgetEvaluation.terminalUi.valueMs,
        finalizationRoundTripMs: result.budgetEvaluation.finalizationRoundTrip.valueMs,
        drainMs: result.budgetEvaluation.drain.valueMs,
        budgetFail,
        assertBudgets: config.assertBudgets,
        jsonPath,
        screenshot: result.screenshot?.path ?? result.screenshot?.error ?? null,
        failures: result.failures ?? [],
      })}`,
    );
    process.exitCode = exitCodeFor({
      ok: Boolean(result.ok),
      budgetEvaluation: result.budgetEvaluation,
      assertBudgets: config.assertBudgets,
    });
  } finally {
    if (!process.env.PI_HEAVY_SESSION_KEEP_TEMP) rmSync(temp, { recursive: true, force: true });
  }
}

// Run only when invoked as the CLI, so tests can import the pure budget
// evaluator / exit-code decision without launching Electron.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`HEAVY_SESSION ${JSON.stringify({ ok: false, error: String(error?.stack ?? error) })}`);
    process.exitCode = 1;
  });
}
