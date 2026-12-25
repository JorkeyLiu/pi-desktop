#!/usr/bin/env node
/**
 * Real touch regression runner for the chained nested-scroller handoff.
 *
 * The transcript, hook and stylesheet are the app's own code built from this
 * checkout; only history is a page-injected fixture — not a provider E2E.
 * Touch drags are real Electron touch input delivered by the main-process
 * driver, never synthetic DOM events.
 *
 * Modes:
 *   node scripts/e2e-transcript-touch-chain.mjs
 *     Current source. Expected: exit 0, every TOUCH_CHAIN_PROBE step ok.
 *   TOUCH_CHAIN_MODE=baseline node scripts/e2e-transcript-touch-chain.mjs
 *     Same fixture with the chained direction forced to 0 in memory (the
 *     pre-fix attribution: every touch/keyboard chained answer was
 *     directionless). Expected: the at-the-list's-top steps fail — the
 *     chained drag's outer scroll reads as a programmatic clamp and follow
 *     re-bottoms — while the mid-list isolation steps still pass.
 *   The Q3 steps (pane hidden mid-drag, touchend lost, fresh touch on
 *   revisit) ride the same run: they fail while a stale tracked identifier
 *   survives the hide, in either mode.
 *
 * Precondition: `pnpm build:js` in this checkout (the page carries the app's
 * built stylesheet). On failure the probe directory (screenshots included)
 * is preserved and printed. Run serially with other Electron checks.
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
const mode = process.env.TOUCH_CHAIN_MODE === "baseline" ? "baseline" : "current";
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? root, "transcript-touch-chain-"));

const scrollInputPath = join(root, "apps/desktop/src/lib/scroll-input.ts");

/** Pre-fix attribution: chained owners are asked with no direction. */
function baselineScrollInputSource(source) {
  const needle = "chainedGestureDirection(event, candidate)";
  assert(source.includes(needle), "baseline transform did not match the chained direction call");
  return source.replace(needle, "0");
}

const baselinePlugin = {
  name: "touch-chain-baseline-scroll-input",
  setup(buildApi) {
    buildApi.onResolve({ filter: /lib\/scroll-input$/ }, () => ({
      path: "scroll-input.baseline",
      namespace: "touch-chain-baseline",
    }));
    buildApi.onLoad({ filter: /.*/, namespace: "touch-chain-baseline" }, async () => ({
      contents: baselineScrollInputSource(await readFile(scrollInputPath, "utf8")),
      loader: "ts",
      resolveDir: dirname(scrollInputPath),
    }));
  },
};

let failed = false;
try {
  await build({
    entryPoints: [join(root, "scripts/e2e/transcript-touch-chain.tsx")],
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

  const env = { ...process.env, PROBE_DIR: temp, TOUCH_CHAIN_MODE: mode };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electronBinary,
    [join(root, "scripts/e2e/transcript-touch-chain-main.cjs")],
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
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith("TOUCH_CHAIN_PROBE "));
  console.log(`transcript-touch-chain mode=${mode}`);
  if (!line) {
    console.log(output.slice(-6000));
    failed = true;
    assert.fail(`No probe result (exit=${code})`);
  }
  const result = JSON.parse(line.slice("TOUCH_CHAIN_PROBE ".length));
  console.log(JSON.stringify({ mode, environment: result.environment, screenshots: result.screenshots, steps: result.steps, failures: result.failures }, null, 1));
  if (result.failures.length) failed = true;
  assert.equal(result.failures.length, 0, `\n${result.failures.join("\n")}`);
  console.log(`transcript touch chain (${mode}): ok`);
} finally {
  if (failed) console.log("PRESERVED_PROBE_DIR " + temp);
  else await rm(temp, { recursive: true, force: true });
}
