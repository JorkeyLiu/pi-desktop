#!/usr/bin/env node
/**
 * Real React/Chromium regression runner for
 * E2E-CONVERSATION-upward-gesture-pauses-follow (docs/spec §9.1).
 *
 * The transcript, hook and stylesheet are the app's own code built from this
 * checkout; only history/stream growth are page-injected fixtures — this is
 * not a full provider E2E. Wheel and jump-button input are real Electron
 * `mouseWheel`/`mouseDown` events delivered by the main-process driver.
 *
 * Modes:
 *   node scripts/e2e-transcript-scroll-race.mjs
 *     Current source. Expected: exit 0 with every SCROLL_RACE_PROBE step ok.
 *   SCROLL_RACE_MODE=baseline node scripts/e2e-transcript-scroll-race.mjs
 *     Same fixture against the pre-fix release timing: an esbuild plugin
 *     strips only the synchronous upward-takeover block from
 *     useTranscriptScroll.ts in memory (nothing on disk changes), restoring
 *     timestamp-only follow release. Expected: the gated-race steps fail
 *     (the flushed follow frame re-bottoms the viewport the wheel just
 *     moved), proving the regression detects the old behavior. The fixture
 *     holds the wheel's scroll event and the follow frame at the test
 *     boundary and delivers the event aged past the 200 ms gesture window;
 *     the wheel itself and the scroller movement are real. On failure the
 *     probe directory (screenshots included) is preserved and printed.
 *
 * Precondition: `pnpm build:js` in this checkout (the page carries the app's
 * built stylesheet). Run serially with other Electron checks; do not run in
 * parallel with another agent's Electron/build work.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const mode = process.env.SCROLL_RACE_MODE === "baseline" ? "baseline" : "current";
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? root, "transcript-scroll-race-"));

const hookPath = join(
  root,
  "apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll.ts",
);

/** Pre-fix hook semantics: timestamp-only release, no synchronous takeover. */
function baselineHookSource(source) {
  const transformed = source.replace(
    /      const el = scrollRef\.current;\n      if \(\n        el &&\n        upwardGestureTakesOverFollow\(\{[\s\S]*?        releaseFollow\(\);\n      \}\n/,
    "",
  );
  assert.notEqual(
    transformed,
    source,
    "baseline transform did not match the takeover block; the hook source moved",
  );
  assert.doesNotMatch(transformed, /upwardGestureTakesOverFollow\(\{/);
  return transformed;
}

const baselinePlugin = {
  name: "scroll-race-baseline-hook",
  setup(buildApi) {
    buildApi.onResolve({ filter: /hooks\/useTranscriptScroll$/ }, () => ({
      path: "useTranscriptScroll.baseline",
      namespace: "scroll-race-baseline",
    }));
    buildApi.onLoad({ filter: /.*/, namespace: "scroll-race-baseline" }, async () => ({
      contents: baselineHookSource(await readFile(hookPath, "utf8")),
      loader: "ts",
      resolveDir: dirname(hookPath),
    }));
  },
};

let failed = false;
try {
  await build({
    entryPoints: [join(root, "scripts/e2e/transcript-scroll-race.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env": JSON.stringify({ DEV: false, MODE: "production" }),
    },
    loader: { ".css": "empty" },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
      i18next: join(root, "apps/desktop/node_modules/i18next"),
      "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
    plugins: mode === "baseline" ? [baselinePlugin] : [],
  });

  const renderer = join(root, "apps/desktop/out/renderer");
  const html = await readFile(join(renderer, "index.html"), "utf8");
  const css = [...html.matchAll(/href="([^" ]+\.css)"/g)].map((match) => match[1]);
  assert(css.length, "Build Desktop in this checkout (pnpm build:js) before running this check");
  await cp(join(renderer, "assets"), join(temp, "assets"), { recursive: true });
  await writeFile(
    join(temp, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8">` +
      `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:">` +
      `${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}</head>` +
      `<body><div id="root"></div><script src="renderer.js"></script></body></html>`,
  );

  const env = { ...process.env, PROBE_DIR: temp, SCROLL_RACE_MODE: mode };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electronBinary,
    [join(root, "scripts/e2e/transcript-scroll-race-main.cjs")],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timer);
  }
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith("SCROLL_RACE_PROBE "));
  console.log(`transcript-scroll-race mode=${mode}`);
  if (!line) {
    console.log(output.slice(-6000));
    failed = true;
    assert.fail(`No probe result (exit=${code})`);
  }
  const result = JSON.parse(line.slice("SCROLL_RACE_PROBE ".length));
  console.log(JSON.stringify({ mode, environment: result.environment, screenshots: result.screenshots, steps: result.steps, failures: result.failures }, null, 1));
  if (result.failures.length) failed = true;
  assert.equal(result.failures.length, 0, `\n${result.failures.join("\n")}`);
  console.log(`transcript scroll race (${mode}): ok`);
} finally {
  if (failed) console.log("PRESERVED_PROBE_DIR " + temp);
  else await rm(temp, { recursive: true, force: true });
}
