import { readStoreSourceSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";

/**
 * Bundled plugins (ADR 0104, ADR 0241).
 *
 * The point of shipping a panel surface as a plugin rather than host code is
 * that it proves the public contribution channel is sufficient. The file view
 * is now a vendored third-party plugin — the artifact the marketplace also
 * publishes — so these assertions guard both halves of that claim: it must be
 * an ordinary plugin any third party could have written, and the copy in this
 * repository must stay traceable to the release it came from.
 */

const read = (path) => readFileSync(resolve(path), "utf8");
const FILE_MANAGER = "resources/plugins/pi.file-manager";
const manifest = JSON.parse(read(`${FILE_MANAGER}/manifest.json`));
const view = read(`${FILE_MANAGER}/views/index.html`);
const viewBundle = read(`${FILE_MANAGER}/views/assets/index.js`);
const upstream = read(`${FILE_MANAGER}/UPSTREAM.md`);
const panelSource = read("src/components/workpanel/WorkPanel.tsx");
const hostProcessSource = read("electron/main/host-process.ts");
const packageJson = JSON.parse(read("package.json"));

test("the file view ships as an ordinary plugin, not a privileged one", () => {
  assert.equal(manifest.id, "pi.file-manager");
  assert.deepEqual(manifest.contributes.views.map((v) => v.id), ["manager"]);
  // Exactly the permissions a third party would have to declare for the same
  // capability — nothing host-only.
  assert.deepEqual([...manifest.permissions].sort(), ["clipboard.write", "fs.read", "ui.view"]);
  assert.equal(manifest.fs.read.root, "workspace");
  assert.deepEqual(manifest.fs.read.scope, ["**"]);
  // A localized title, because the panel menu shows it to the user.
  assert.equal(typeof manifest.contributes.views[0].title.en, "string");
  assert.equal(typeof manifest.contributes.views[0].title["zh-CN"], "string");
  // Vendored from an MIT-licensed repository, so the license travels with it.
  assert.equal(manifest.license, "MIT");
  assert.ok(existsSync(resolve(`${FILE_MANAGER}/LICENSE`)));
});

test("the file view is a sandboxed page over the public bridge", () => {
  // The two host-mediated actions, and the plugin's own panel channels. All of
  // them are public SDK surface: the page can reach nothing else.
  for (const channel of [
    "fs.openDefault",
    "fs.reveal",
    "fm.read",
    "fm.write",
    "clipboard.writeText",
  ]) {
    assert.ok(
      viewBundle.includes(channel),
      `expected the view to call ${channel} over the bridge`,
    );
  }
  assert.match(viewBundle, /pluginBridge/);
  // No Node, no Electron, no host internals: it is a sandboxed page.
  assert.doesNotMatch(view, /require\(|import\s+.*from\s+["']node:|ipcRenderer/);
  assert.doesNotMatch(viewBundle, /require\(|ipcRenderer/);
  // The titlebar height is read, not hard-coded, so the same file also works
  // in a detached panel window.
  assert.match(viewBundle, /var\(--pi-plugin-titlebar-height, 0px\)/);
  assert.match(view, /meta name="pi-plugin-chrome" content="v2"/);
});

test("the vendored copy stays traceable to its upstream release", () => {
  assert.match(upstream, /github\.com\/Tioit-Wang\/pi-desktop-plugin-file-manager/);
  assert.match(upstream, /d36ebe9f7fb82ee71e87670b0a65403660b18a00/);
  assert.match(upstream, /`v0\.5\.2`/, "UPSTREAM.md must name the vendored base tag");

  // This copy is a deliberately maintained local variant, not the upstream
  // release itself (ADR 0241 decision 7). The local version must sort strictly
  // above the vendored base and strictly below the next stable upstream
  // release: the plugin center's strictly-newer rule then still offers a real
  // 0.5.3 when upstream publishes one, while a later local build can outrank
  // this one.
  const localVersion = parseVersion(manifest.version);
  assert.equal(manifest.version, "0.5.3-pi.1");
  assert.equal(compareVersion(localVersion, parseVersion("0.5.2")), 1);
  assert.equal(compareVersion(localVersion, parseVersion("0.5.3")), -1);

  // Every shipped file — untouched, locally revised, or locally added — has
  // its checksum recorded, so a silent edit cannot pass as a recorded state.
  for (const file of [
    "main.js",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "package.json",
    ".gitignore",
    "manifest.json",
    "views/index.html",
    "views/assets/index.js",
  ]) {
    const hash = createHash("sha256")
      .update(readFileSync(resolve(`${FILE_MANAGER}/${file}`)))
      .digest("hex");
    assert.ok(
      upstream.includes(hash),
      `expected UPSTREAM.md to record the ${file} checksum`,
    );
  }
});

test("the shipped view is reproducible from the vendored source", () => {
  // The bundle in views/ is built from this checked-in source and lockfile, so
  // the source cannot quietly drift away from what ships.
  for (const file of [
    "views-src/src/App.tsx",
    "views-src/src/components/EditorPane.tsx",
    "views-src/src/lib/paneActions.ts",
    "views-src/index.html",
    "views-src/vite.config.ts",
    "views-src/package.json",
    "views-src/pnpm-lock.yaml",
    "views-src/pnpm-workspace.yaml",
    "views-src/verify-pane.mjs",
  ]) {
    assert.ok(
      existsSync(resolve(`${FILE_MANAGER}/${file}`)),
      `expected the reproducible source to include ${file}`,
    );
  }
  // The source package carries the same revision as the manifest.
  const sourcePackage = JSON.parse(read(`${FILE_MANAGER}/views-src/package.json`));
  assert.equal(sourcePackage.version, manifest.version);
  // A dependency tree is an install artifact, never a repository input: the
  // plugin's ignore file keeps it, and build output, untracked.
  const ignore = read(`${FILE_MANAGER}/.gitignore`);
  assert.match(ignore, /^views-src\/node_modules\/$/m);
  assert.match(ignore, /^dist\/$/m);
  // One `relative/path<space>sha256` line per source file, sorted by path and
  // hashed as UTF-8, over the whole tree minus node_modules/ and dist/. This is
  // a provenance record over the checked-in source: editing a vendored file
  // without updating the record in UPSTREAM.md fails here. It is not a build
  // check — a stale bundle with a fresh digest still passes. Proving the
  // artifact is the deterministic rebuild and the `git status` comparison that
  // UPSTREAM.md's synchronization section documents.
  assert.ok(
    upstream.includes(`views-src sorted digest: ${sourceDigest()}`),
    "expected UPSTREAM.md to record the current views-src digest",
  );
});

test("the host no longer bundles the old Files plugin", () => {
  // Its view is what this plugin replaced. host-core drops the stale registry
  // row through `drop_missing_builtin` on the first launch after the swap.
  assert.equal(existsSync(resolve("resources/plugins/pi.files")), false);
});

test("the host no longer offers Files or Browser as built-in tools", () => {
  assert.doesNotMatch(panelSource, /const HEADER_TOOLS/);
  assert.doesNotMatch(panelSource, /kind: "browser"/);
  assert.doesNotMatch(panelSource, /kind: "terminal"/);
  // Review and file remain artifact/resource surfaces the conversation opens.
  assert.match(panelSource, /activeTab\?\.kind === "file"/);
  assert.match(panelSource, /activeTab\?\.kind === "review"/);
});

test("Review opens only from an explicit user action", () => {
  // The New launcher row and the viewport-fixed toggle are the only ways in,
  // so a workspace edit can no longer reveal or activate Review by itself.
  const storeSource = readStoreSourceSync();
  assert.doesNotMatch(storeSource, /shouldOpenReviewArtifact/);
  assert.doesNotMatch(storeSource, /toolWorkPanelTab\("review"\)/);
  assert.match(panelSource, /toolWorkPanelTab\("review"\)/);
});

test("Browser ships as an ordinary plugin over the public CDP API", () => {
  const browserManifest = JSON.parse(read("resources/plugins/pi.browser/manifest.json"));
  const browserMain = read("resources/plugins/pi.browser/main.js");
  const browserView = read("resources/plugins/pi.browser/views/browser.html");
  assert.equal(browserManifest.id, "pi.browser");
  assert.deepEqual(browserManifest.contributes.views.map((v) => v.id), ["browser"]);
  assert.deepEqual(
    [...browserManifest.permissions].sort(),
    ["agent.tool.register", "browser.cdp", "ui.view"],
  );
  assert.equal(typeof browserManifest.contributes.views[0].title.en, "string");
  assert.equal(typeof browserManifest.contributes.views[0].title["zh-CN"], "string");
  assert.match(browserMain, /pi\.agent\.registerTool/);
  assert.match(browserMain, /pi\.browser\.(navigate|snapshot|cdp)/);
  assert.match(browserView, /pluginBridge/);
  assert.match(browserView, /browser\.setBounds/);
  assert.doesNotMatch(browserView, /require\(|ipcRenderer|webview/);
});

test("Browser declares plan-safe actions for Plan-mode URL inspection (ADR 0211)", () => {
  const browserMain = read("resources/plugins/pi.browser/main.js");
  // The planSafeActions list must be declared on the registered tool.
  assert.match(browserMain, /planSafeActions\s*:\s*PLAN_SAFE_ACTIONS/);
  // The list itself must declare the four read-only actions the user needs.
  assert.match(
    browserMain,
    /PLAN_SAFE_ACTIONS\s*=\s*\[\s*"navigate"\s*,\s*"snapshot"\s*,\s*"screenshot"\s*,\s*"console"\s*\]/,
  );
  // The mutating actions must NOT appear in PLAN_SAFE_ACTIONS, otherwise
  // Plan mode would be able to click/fill/evaluate arbitrary pages.
  const planSafeMatch = browserMain.match(/PLAN_SAFE_ACTIONS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(planSafeMatch, "PLAN_SAFE_ACTIONS array must exist");
  for (const unsafe of ["click", "fill", "evaluate", "cdp"]) {
    assert.doesNotMatch(
      planSafeMatch[1],
      new RegExp('"' + unsafe + '"'),
      `mutating action ${unsafe} must not appear in PLAN_SAFE_ACTIONS`,
    );
  }
});


test("Advisor is temporarily not bundled", () => {
  assert.equal(existsSync(resolve("resources/plugins/pi.advisor")), false);
});

test("bundled plugins are packaged and located at runtime", () => {
  assert.ok(
    packageJson.build.extraResources.some(
      (entry) => entry.from === "resources/plugins" && entry.to === "plugins",
    ),
    "resources/plugins must be copied outside the asar",
  );
  // host-core cannot know whether it runs from resources/ or a checkout, so
  // Electron resolves the directory and hands it over.
  assert.match(hostProcessSource, /function resolveBuiltinPluginsDir\(\)/);
  assert.match(hostProcessSource, /PI_DESKTOP_BUILTIN_PLUGINS_DIR/);
  assert.match(hostProcessSource, /join\(process\.resourcesPath \|\| "", "plugins"\)/);
});

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const parseVersion = (value) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value);
  assert.ok(match, `unparseable version: ${value}`);
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4] ?? null,
  };
};

const compareVersion = (left, right) => {
  for (let index = 0; index < left.core.length; index += 1) {
    if (left.core[index] !== right.core[index]) {
      return left.core[index] < right.core[index] ? -1 : 1;
    }
  }
  // A pre-release sorts before the release it leads up to.
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return left.prerelease.localeCompare(right.prerelease) < 0 ? -1 : 1;
};

// Digest of the vendored view source: one `relative/path<space>sha256` line per
// file, sorted by path, hashed as UTF-8, excluding install and build output.
const sourceDigest = () => {
  const root = resolve(FILE_MANAGER);
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(join(root, "views-src"));
  const ledger = files
    .map((file) => relative(root, file).split(sep).join("/"))
    .map((path) => [path, readFileSync(join(root, path))])
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, buffer]) => `${path} ${sha256(buffer)}\n`)
    .join("");
  return sha256(Buffer.from(ledger, "utf8"));
};
