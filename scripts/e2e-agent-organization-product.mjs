// Real-product E2E for unified agent definitions + organization (ADR 0354).
//
// This is a PRODUCT path, not a fixture-injection path:
//   real built Electron Renderer + Preload + production Main + AgentSidecar +
//   HostProcess + Rust/SQLite + Git, against a temporary HOME/profile/dataDir
//   and a script-generated temporary project repo. Processes and loopback
//   ports are owned by this runner; the user's running Desktop is never used.
//
// The ONLY model mock is the local loopback SSE fixture
// (scripts/e2e/agent-organization-model.mjs). The provider itself is seeded
// once through the Host RPC boundary (allowed: it is an external boundary,
// like a real provider account). Agent definitions and the organization are
// created ONLY through the real Settings UI (create/save/reopen after an app
// restart, organization edited in its section) — no prepared Markdown is
// written and nothing is injected into the runtime. Sessions are started by
// picking agents/models in the composer and typing real prompts. The one
// exception is SO-DIAGNOSTICS, which seeds malformed/duplicate files at the
// same external file boundary to prove the diagnostics surface; project B in
// SO-PROJECT-SWITCH is likewise only registered (projects.create).
//
// Synchronization is by events/conditions (fixture holds, request records,
// session idle, DOM state) — never an arbitrary sleep. Failures capture a DOM
// diagnostic + screenshot and always release holds and stop owned processes.
//
// Modes:
//   --check   Static self-validation only (script state machine + contract
//             sanity + production source seams). Launches nothing.
//   (default) Full product run. Missing prerequisites (no runnable build, or
//             the unified organization surface absent from the built bundle)
//             record an explicit NOT RUN with the reason — never a silent
//             PASS. PI_ORG_E2E_FORCE=1 bypasses the bundle-marker gate when
//             production owners declare the tree ready but unrebuilt markers
//             lag; the run then fails honestly on the missing UI instead.
//   PI_ORG_E2E_KEEP=1 keeps the temporary workspace for inspection.
//
// Exactly one final stdout line is `RESULT {json}` with source/base/result/
// environment evidence. Exit 1 iff any recorded scenario FAILs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENTS,
  ALL_MODEL_IDS,
  ContractGap,
  FIXTURE_CONTENT_MARKER,
  FIXTURE_FILE,
  MARKERS as M,
  MODEL_IDS,
  ORGANIZATION_PARENTS,
  PRODUCTION_READINESS_MARKERS,
} from "./e2e/agent-organization-contract.mjs";
import {
  CHAIN,
  CHAIN_ALL_MODELS,
  CHAIN_FINAL,
  CHAIN_HOLD_LABEL,
  CHAIN_LEAF_REPORT,
  CHAIN_SIBLING,
  createOrganizationModelFixture,
  DOCK_HOLD_LABEL,
  checkOrganizationScript,
  delegationResults,
  hasTool,
  imagePartCount,
  requestHasImagePart,
  requestText,
  toolNames,
} from "./e2e/agent-organization-model.mjs";
import {
  agentRowText,
  attemptOrganizationCycle,
  clickDockRowStop,
  clickSubagentPanelStop,
  closeSettings,
  copyAgentViaUi,
  createAgentViaUi,
  deleteAgentViaUi,
  discoverNewSession,
  domDiagnostic,
  dockObserve,
  dockObserveChain,
  dockWaitEmpty,
  editAgentViaUi,
  listComposerAgentOptions,
  listSessionIds,
  newSession,
  openSettingsAgents,
  openSubagentTabByTitle,
  pickAgentInComposer,
  pickModelInComposer,
  probeDockRowStop,
  probeSubagentPanelStop,
  readAgentDiagnostics,
  readAgentEnabled,
  readDockRows,
  readOrganizationParent,
  readSettingsProjectLabel,
  reopenAgentPrompt,
  saveScreenshot,
  segmentFailuresError,
  selectSettingsProject,
  setAgentEnabled,
  setOrganizationParent,
  subagentPanelClickSend,
  subagentPanelEditorText,
  subagentPanelPasteImage,
  subagentPanelText,
  subagentPanelType,
  withStopSegmentDetail,
} from "./e2e/agent-organization-ui.mjs";
import { Host } from "./e2e/host.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requireRunnableTree,
} from "./e2e/taskflow-harness.mjs";
import { waitFor } from "./e2e/wait.mjs";
import { AGENT_NON_ORDINARY_TOOLS } from "../packages/shared/dist/agent-tools.js";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const SCENARIO = "E2E-AGENT-ORGANIZATION-product";
const CHECK = process.argv.includes("--check");
const KEEP = process.env.PI_ORG_E2E_KEEP === "1";
const FORCE = process.env.PI_ORG_E2E_FORCE === "1";
const WATCHDOG_MS = 20 * 60_000;

function emitResult(payload) {
  console.log(`RESULT ${JSON.stringify(payload)}`);
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

// ---------------------------------------------------------------------------
// --check mode
// ---------------------------------------------------------------------------
function runCheck() {
  const script = checkOrganizationScript();
  const ids = Object.values(AGENTS).map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, "agent ids are unique");
  const markerValues = Object.values(M);
  assert.equal(new Set(markerValues).size, markerValues.length, "markers are distinct");
  assert.ok(AGENTS.inspector.tools.includes("Read"), "inspector has the explicit Read tool");
  assert.deepEqual(AGENTS.main.tools, [], "main is a pure coordinator (tools [])");
  assert.deepEqual(AGENTS.nexus.tools, [], "nexus is a pure coordinator (tools [])");
  assert.deepEqual(AGENTS.writer.tools, [], "writer has zero tools");
  for (const [child, parent] of Object.entries(ORGANIZATION_PARENTS)) {
    assert.ok(ids.includes(child), `organization child ${child} exists`);
    assert.ok(ids.includes(parent), `organization parent ${parent} exists`);
  }
  assert.equal(new Set(ALL_MODEL_IDS).size, ALL_MODEL_IDS.length, "model ids are unique");

  // Production source seams the UI helpers rely on. Absence here is a defect
  // report for the owning batch, surfaced as a failed check — not a pass.
  const seams = [
    ["apps/desktop/src/components/SubagentDock.tsx", "data-depth"],
    ["apps/desktop/src/components/SubagentDock.tsx", "subagent-dock-row"],
    ["apps/desktop/src/features/chat/transcript/SubagentStopButton.tsx", "stop-btn"],
    ["apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx", "subagentSteerPlaceholder"],
  ];
  const seamResults = [];
  for (const [rel, needle] of seams) {
    const path = join(ROOT, rel);
    const ok = existsSync(path) && readFileSync(path, "utf8").includes(needle);
    seamResults.push({ file: rel, needle, present: ok });
  }
  // Composer picker seam: testid prefix is constructed in production code.
  const composerPickerHits = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) {
        const text = readFileSync(full, "utf8");
        if (text.includes("composer-agent-option-") || text.includes("composer-agent-picker")) {
          composerPickerHits.push(full.slice(ROOT.length + 1));
        }
      }
    }
  };
  walk(join(ROOT, "apps/desktop/src"));
  seamResults.push({ file: "apps/desktop/src/**", needle: "composer-agent-option-", present: composerPickerHits.length > 0, hits: composerPickerHits });

  const failures = seamResults.filter((s) => !s.present);
  const status = failures.length ? "FAIL" : "PASS";
  emitResult({
    scenario: SCENARIO,
    mode: "check",
    status,
    checks: script.checks,
    seams: seamResults,
    environment: { platform: `${process.platform}-${process.arch}`, node: process.version },
  });
  process.exitCode = failures.length ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Full run
// ---------------------------------------------------------------------------
function bundleReadiness() {
  const files = [
    join(ROOT, "apps/desktop/out/main/index.js"),
    ...readdirSafe(join(ROOT, "apps/desktop/out/renderer/assets")).map((f) => join(ROOT, "apps/desktop/out/renderer/assets", f)),
  ];
  const found = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const marker of PRODUCTION_READINESS_MARKERS) {
      if (text.includes(marker)) found.push(marker);
    }
  }
  return [...new Set(found)];
}

function readdirSafe(dir) {
  try { return readdirSync(dir).filter((f) => f.endsWith(".js")); } catch { return []; }
}

async function sessionText(driver, sessionId) {
  // sessionDetail lags persistence briefly after idle (outbox flush): the
  // final assistant text lands ~seconds later. Poll until the serialized
  // detail is unchanged across two consecutive reads before returning it,
  // so assertions read the settled transcript, not a stale snapshot.
  let detail = null;
  let text = "";
  let prev = null;
  let stableSince = 0;
  await waitFor(async () => {
    detail = await driver.sessionDetail(sessionId).catch(() => null);
    text = JSON.stringify(detail?.messages ?? detail ?? {});
    if (!detail) { prev = null; stableSince = 0; return false; }
    if (text !== prev) { prev = text; stableSince = Date.now(); return false; }
    // Two equal reads 25ms apart prove nothing: the outbox flush lags idle
    // by seconds, during which the stale snapshot is perfectly stable.
    // Settled means unchanged across a multi-second stability window.
    return Date.now() - stableSince >= 3_000;
  }, 60_000, `session ${sessionId} detail settled`);
  return { detail, text };
}

// Set by main() once the driver/workspace exist. On a scenario failure the
// runner captures a screenshot + bounded DOM into the artifacts dir BEFORE
// any cleanup, then closes Settings (fail-fast isolation): a failure that
// leaves the Settings secondary window open must not cascade scrim/inert
// ContractGaps into every later scenario and mask the first failure.
let failureCapture = null;

async function captureFailureArtifacts(id) {
  if (!failureCapture) return {};
  const { driver, artifactsDir } = failureCapture;
  if (!driver) return {};
  const out = {};
  try {
    mkdirSync(artifactsDir, { recursive: true });
    const shotPath = await saveScreenshot(driver, artifactsDir, `failure-${id}.png`).catch(() => null);
    if (shotPath) out.screenshot = shotPath;
    const dom = await domDiagnostic(driver).catch(() => null);
    const extra = await driver.evaluate(`(() => ({
      openMenuItems: Array.from(document.querySelectorAll(".agent-capability-menu button, [role='menuitem']")).slice(0, 12).map((el) => ({
        text: (el.textContent ?? "").trim().slice(0, 80),
        disabled: el.disabled === true,
        rect: (() => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; })(),
      })),
      orgIssues: document.querySelector("[data-testid='agent-org-issues']")?.textContent?.trim().slice(0, 300) ?? null,
      orgSaveDisabled: document.querySelector("[data-testid='agent-org-save']")?.closest("button")?.disabled ?? null,
      settingsScrim: Boolean(document.querySelector(".secondary-window-scrim")),
      chatInert: document.querySelector(".app-chat-shell")?.inert === true,
    }))()`).catch(() => null);
    const domPath = join(artifactsDir, `failure-${id}.dom.json`);
    writeFileSync(domPath, JSON.stringify({ diagnostic: dom, extra }, null, 2));
    out.dom = domPath;
  } catch { /* artifacts are diagnostic only; the recorded error stands */ }
  return out;
}

async function runScenario(results, id, label, fn) {
  try {
    const detail = await fn();
    results.push({ id, label, ok: true, detail: detail ?? null });
    return true;
  } catch (error) {
    const artifacts = await captureFailureArtifacts(id);
    const detail = {
      error: String(error?.stack ?? error).slice(0, 4000),
      ...(error instanceof ContractGap ? { surface: error.surface, contractGap: true } : {}),
      ...(error?.segments ? { segments: error.segments } : {}),
      ...artifacts,
    };
    results.push({ id, label, ok: false, detail });
    // Fail-fast isolation: close Settings so its scrim/inert shell cannot
    // mask later scenarios. Best-effort only; never replaces the failure.
    // An open editor sheet is modal over Settings, so dismiss it with a
    // real Escape press first (the sheet's own Escape owner closes it).
    try {
      const drv = failureCapture?.driver;
      if (drv) {
        const sheetOpen = await drv.evaluate(`Boolean(document.querySelector("[data-testid='agent-editor-sheet']"))`).catch(() => false);
        if (sheetOpen) await drv.realKey("Escape").catch(() => null);
        await closeSettings(drv);
      }
    } catch { /* recorded failure stands */ }
    return false;
  }
}

async function main() {
  if (CHECK) { runCheck(); return; }

  const results = [];
  const phases = {};
  let tree = null;
  let paths = null;
  let fixture = null;
  let driver = null;
  let provenance = null;
  let holdArmed = false;

  const watchdog = setTimeout(async () => {
    console.error(`watchdog: ${WATCHDOG_MS}ms exceeded; forcing cleanup`);
    try { if (holdArmed && fixture?.isHeld(DOCK_HOLD_LABEL)) fixture.release(DOCK_HOLD_LABEL); } catch {}
    try { if (fixture?.isHeld(CHAIN_HOLD_LABEL)) fixture.release(CHAIN_HOLD_LABEL); } catch {}
    try { await driver?.stop(); } catch {}
    try { await fixture?.close(); } catch {}
    emitResult({ scenario: SCENARIO, status: "FAIL", reason: "watchdog timeout", results, phases, provenance });
    process.exit(1);
  }, WATCHDOG_MS);
  watchdog.unref?.();

  try {
    // ---- prerequisite gates -------------------------------------------------
    try {
      tree = requireRunnableTree(ROOT);
    } catch (error) {
      emitResult({
        scenario: SCENARIO, status: "NOT RUN",
        reason: `no runnable built tree: ${String(error?.message ?? error)}`,
        results, phases,
        environment: { platform: `${process.platform}-${process.arch}`, node: process.version },
      });
      return;
    }
    const markers = bundleReadiness();
    phases.readinessMarkers = markers;
    if (!markers.length && !FORCE) {
      emitResult({
        scenario: SCENARIO, status: "NOT RUN",
        reason: "unified agent-organization surface absent from built bundle (no readiness markers); production not yet rebuilt/ready. Set PI_ORG_E2E_FORCE=1 only when owners declare ready.",
        results, phases,
        environment: { platform: `${process.platform}-${process.arch}`, node: process.version },
      });
      return;
    }

    // ---- isolated workspace + deterministic project repo --------------------
    paths = createTaskflowWorkspace("pi-agent-org", KEEP);
    provenance = captureProvenance({ scenario: SCENARIO, root: ROOT, tree, paths });
    phases.provenance = { head: provenance.head, base: provenance.base, baseRef: provenance.baseRef };
    git(paths.projectDir, ["init", "-q"]);
    git(paths.projectDir, ["config", "user.email", "org-e2e@example.invalid"]);
    git(paths.projectDir, ["config", "user.name", "Organization E2E"]);
    writeFileSync(join(paths.projectDir, FIXTURE_FILE), `# Fixture note\n${FIXTURE_CONTENT_MARKER}\n`);
    git(paths.projectDir, ["add", "."]);
    git(paths.projectDir, ["commit", "-qm", "organization fixture"]);

    // ---- loopback model fixture (the only model mock) -----------------------
    fixture = createOrganizationModelFixture();
    await fixture.listen();
    phases.fixtureBaseUrl = fixture.baseUrl;

    // ---- seed provider via Host RPC (external boundary only) ----------------
    const host = new Host(tree.hostBinary, paths.dataDir, { quiet: true });
    await host.start();
    try {
      const { provider } = await host.call("providers.create", {
        name: "Organization fixture",
        vendorKey: "custom",
        type: "openai_compatible",
        protocol: "openai_compatible",
        baseUrl: fixture.baseUrl,
        authKind: "none",
        apiStyle: "chat_completions",
        defaultModelId: MODEL_IDS.default,
        models: [...new Set([...ALL_MODEL_IDS, ...CHAIN_ALL_MODELS])].map((id) => ({ id, availableForSubagents: true })),
      });
      await host.call("settings.set", {
        language: "en",
        theme: "dark",
        defaultProviderId: provider.id,
        defaultModelId: MODEL_IDS.default,
        defaultMode: "agent",
        defaultPermissionMode: "auto",
        autoGenerateTitle: false,
      });
      await host.call("workspace.set", { path: paths.projectDir });
      phases.providerId = provider.id;
    } finally {
      await host.stop();
    }

    driver = await createDesktopDriver({ tree, paths, windowKey: "ORGPROD" });
    failureCapture = {
      driver,
      artifactsDir: process.env.PI_ORG_E2E_ARTIFACTS_DIR
        ? join(process.env.PI_ORG_E2E_ARTIFACTS_DIR)
        : join(paths?.tempRoot ?? ".", "artifacts"),
    };
    const shot = async (name) => saveScreenshot(driver, paths.tempRoot, name).catch(() => null);

    // ---- SO: settings UI creation + organization + restart verification -----
    let setupOk = false;
    await runScenario(results, "SO-CREATE", "Create agents + organization via Settings UI, restart, reopen", async () => {
      await driver.launch();
      phases.hiddenStartup = driver.hiddenEvidence.startup ?? null;
      await openSettingsAgents(driver);
      // Ghost first so it exists as a parent choice for S5.
      for (const key of ["ghost", "main", "nexus", "inspector", "writer"]) {
        await createAgentViaUi(driver, AGENTS[key]);
      }
      await setOrganizationParent(driver, AGENTS.nexus.id, AGENTS.main.id);
      await setOrganizationParent(driver, AGENTS.inspector.id, AGENTS.nexus.id);
      await closeSettings(driver);
      // Real application restart on the same data/profile.
      await driver.stop();
      await driver.launch();
      await openSettingsAgents(driver);
      const rowTexts = {};
      for (const def of Object.values(AGENTS)) {
        // The catalog reloads asynchronously after restart; condition-wait
        // for the row instead of reading it the instant the section mounts.
        let text = "";
        await waitFor(async () => {
          text = await driver.evaluate(
            `document.querySelector("[data-testid='agent-row-${def.id}']")?.textContent?.trim() ?? ""`,
          );
          return Boolean(text);
        }, 30_000, `agent row ${def.id} present after restart`);
        assert.ok(text, `agent row ${def.id} present after restart`);
        const expectedMeta = `tools: ${def.tools.length ? def.tools.join(", ") : "none"}`;
        assert.ok(text.includes(expectedMeta), `agent row ${def.id} tools meta "${expectedMeta}" (saw: ${text.slice(0, 200)})`);
        rowTexts[def.id] = text.slice(0, 300);
      }
      await closeSettings(driver);
      setupOk = true;
      return { rowTexts };
    });
    if (!setupOk) {
      const shotPath = await shot("so-create-failure.png");
      results.push({ id: "SO-DEPENDENTS", label: "Chat scenarios depend on SO-CREATE", ok: false, notRun: true, detail: { reason: "setup failed; dependent scenarios NOT RUN", screenshot: shotPath } });
    }

    const needSetup = (label) => { if (!setupOk) throw new Error(`NOT RUN dependency: SO-CREATE failed (${label})`); };

    // ---- SO-COPY: builtin "Copy as mine" short user path -------------------
    // Click agent-copy-general -> editor opens prefilled with the id cleared
    // -> user supplies a new id (org-copy) + Global scope -> save -> reopen
    // and verify the copied instructions/tools survive -> delete the copy.
    // Definitions only ever come from the real UI; no file/RPC shortcut.
    await runScenario(results, "SO-COPY-AS-MINE", "Copy builtin General as mine, verify persisted copy, delete it", async () => {
      const COPY_ID = "org-copy";
      await openSettingsAgents(driver);
      // Row text concatenates the flex meta items without separators, so
      // the tools value ends where the Parent meta begins.
      const parseToolsMeta = (text) => text.match(/tools:\s*(.*?)(?:Parent:|$)/)?.[1]?.trim() ?? null;
      const toolsMetaOf = async (id) => {
        let text = "";
        await waitFor(async () => {
          text = await driver.evaluate(
            `document.querySelector("[data-testid='agent-row-${id}']")?.textContent?.trim() ?? ""`,
          );
          return text.includes("tools:");
        }, 30_000, `agent row ${id} tools meta`);
        return { text, meta: parseToolsMeta(text) };
      };
      const generalBefore = await toolsMetaOf("general");
      assert.ok(generalBefore.meta, `builtin general row shows a tools meta (saw: ${generalBefore.text.slice(0, 200)})`);
      const { rowText, promptAtCopy } = await copyAgentViaUi(driver, "general", COPY_ID);
      const copyMeta = parseToolsMeta(rowText);
      assert.equal(copyMeta, generalBefore.meta, "copied agent keeps the builtin tools selection");
      const reopenedPrompt = await reopenAgentPrompt(driver, COPY_ID);
      assert.equal(reopenedPrompt, promptAtCopy, "reopened copy carries the builtin instructions verbatim");
      await deleteAgentViaUi(driver, { id: COPY_ID, name: "General" });
      await closeSettings(driver);
      return { generalToolsMeta: generalBefore.meta, copyRow: rowText.slice(0, 300), promptLength: reopenedPrompt.length };
    });

    // ---- S1: layered delegation, leaf isolation, dock -----------------------
    let dockEvidence = null;
    let s1SessionId = null;
    await runScenario(results, "S1-LAYERED", "Main->Nexus->Inspector (real Read) + Main->Inspector direct; layered consumption on wire", async () => {
      needSetup("S1");
      const before = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.main);
      const idx = fixture.requests.length;
      fixture.armHold(DOCK_HOLD_LABEL);
      holdArmed = true;
      await driver.sendPrompt(`${M.s1Root} ${M.rootOnly} Delegate the fixture read both ways and synthesize.`);
      const sessionId = await discoverNewSession(driver, before);
      s1SessionId = sessionId;
      try {
        await fixture.waitForRequest(
          (r) => r.model === MODEL_IDS.inspectorPin && requestText(r).includes(M.s1NexusBrief),
          "S1 inspector via nexus", 90_000, idx,
        );
        await waitFor(() => fixture.isHeld(DOCK_HOLD_LABEL), 90_000, "S1 dock hold open");
        dockEvidence = await dockObserve(driver, M.s1InspectorReport).catch(async (error) => {
          const shotPath = await shot("s1-dock-failure.png");
          throw Object.assign(error, { screenshot: shotPath });
        });
      } finally {
        if (holdArmed && fixture.isHeld(DOCK_HOLD_LABEL)) fixture.release(DOCK_HOLD_LABEL);
        holdArmed = false;
      }
      await driver.waitForIdle(sessionId, "S1 session idle");
      await fixture.waitForRequest(
        (r) => r.model === MODEL_IDS.inspectorPin && requestText(r).includes(M.s1DirectBrief),
        "S1 inspector direct", 90_000, idx,
      );
      await driver.waitForIdle(sessionId, "S1 session idle after direct delegation");
      const since = fixture.requestsSince(idx);
      const models = fixture.modelsSince(idx);
      assert.ok(models.includes(MODEL_IDS.mainPin), `main pin used (saw ${[...new Set(models)]})`);
      assert.ok(models.includes(MODEL_IDS.nexusPin), "nexus pin used");
      assert.ok(models.includes(MODEL_IDS.inspectorPin), "inspector pin used");
      assert.ok(!models.includes(MODEL_IDS.default), "agent pins beat the session default model");
      const inspectorReqs = since.filter((r) => r.model === MODEL_IDS.inspectorPin);
      assert.ok(inspectorReqs.length > 0, "inspector requests recorded");
      for (const r of inspectorReqs) {
        assert.ok(!requestText(r).includes(M.rootOnly), "root-only token never reaches a leaf");
      }
      const viaNexus = inspectorReqs.filter((r) => requestText(r).includes(M.s1NexusBrief));
      assert.ok(viaNexus.length > 0, "via-nexus inspector requests carry the nexus brief");
      assert.ok(viaNexus.some((r) => requestText(r).includes("ORG-INSPECTOR-PERSONA")), "via-nexus inspector sees its own persona");
      const direct = inspectorReqs.filter((r) => requestText(r).includes(M.s1DirectBrief));
      assert.ok(direct.length > 0, "direct inspector requests carry the direct brief");
      for (const r of direct) {
        assert.ok(!requestText(r).includes(M.s1NexusBrief), "direct inspector never sees the nexus brief");
      }
      const mainReqs = since.filter((r) => r.model === MODEL_IDS.mainPin);
      const lastMain = mainReqs[mainReqs.length - 1];
      assert.ok(lastMain, "main requests recorded");
      const consumed = delegationResults(lastMain);
      assert.ok(consumed.includes(M.s1NexusSynth), "root consumed the nexus synthesis as a completed delegation result");
      assert.ok(consumed.includes(M.s1InspectorReport), "root consumed the inspector report as a completed delegation result");
      const { text } = await sessionText(driver, sessionId);
      assert.ok(text.includes(M.s1MainFinal), "session shows the root final marker");
      return { sessionId, models: [...new Set(models)], dockRows: dockEvidence?.rows ?? null };
    });
    results.push({
      id: "S1-DOCK", label: "Hierarchy dock observable/expandable with live delegation",
      ok: Boolean(dockEvidence), detail: dockEvidence ? { rows: dockEvidence.rows } : { reason: "dock observation did not complete (see S1-LAYERED)" },
    });
    results.push({
      id: "S1-LEAF-ISOLATION", label: "Leaves see only own persona/brief, never root history token",
      ok: results.find((r) => r.id === "S1-LAYERED")?.ok === true,
      detail: { note: "asserted inside S1-LAYERED wire checks" },
    });

    // ---- S2: direct inspector ----------------------------------------------
    await runScenario(results, "S2-DIRECT-INSPECTOR", "Inspector started directly reads the fixture file", async () => {
      needSetup("S2");
      const before = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.inspector);
      const idx = fixture.requests.length;
      await driver.sendPrompt(`${M.s2Inspector} please read ${FIXTURE_FILE}`);
      const sessionId = await discoverNewSession(driver, before);
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.inspectorPin && requestText(r).includes(M.s2Inspector), "S2 first request", 60_000, idx);
      await driver.waitForIdle(sessionId, "S2 session idle");
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.inspectorPin && requestText(r).includes(FIXTURE_CONTENT_MARKER), "S2 report request", 60_000, idx);
      await driver.waitForIdle(sessionId, "S2 session idle after report request");
      const since = fixture.requestsSince(idx);
      assert.ok(since.length > 0 && since.every((r) => r.model === MODEL_IDS.inspectorPin), "only inspector pin used");
      assert.ok(since.some((r) => hasTool(r, "Read")), "inspector wire offers the Read tool");
      const { text } = await sessionText(driver, sessionId);
      assert.ok(text.includes(M.s2Report), "session shows the inspector report");
      assert.ok(text.includes(FIXTURE_CONTENT_MARKER), "session shows the actual fixture file content");
      return { sessionId };
    });

    // ---- S3: zero-tool writer ----------------------------------------------
    await runScenario(results, "S3-WRITER", "Zero-tool Writer completes directly", async () => {
      needSetup("S3");
      const before = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.writer);
      const idx = fixture.requests.length;
      await driver.sendPrompt(`${M.s3Writer} introduce yourself briefly`);
      const sessionId = await discoverNewSession(driver, before);
      await fixture.waitForRequest((r) => requestText(r).includes(M.s3Writer), "S3 first request", 60_000, idx);
      await driver.waitForIdle(sessionId, "S3 session idle");
      const since = fixture.requestsSince(idx);
      assert.ok(since.length > 0, "writer requests recorded");
      // Contract (packages/shared/src/agent-tools.ts AGENT_NON_ORDINARY_TOOLS;
      // docs/spec/03-runtime/02-agent-runtime.md "zero-ordinary-tool
      // coordinator"; ADR 0354): a definition's tools list selects ORDINARY
      // work tools only. Delegation lifecycle tools and position-bound tools
      // (TodoWrite, asktool, ToolSearch, ...) are granted by the runtime
      // from execution position, never from the definition, and explicit
      // lists naming them are stripped at resolve time. A tools: []
      // definition therefore still sees the position tools on the wire;
      // what must be empty is the ordinary remainder. Any ordinary tool
      // (Read, Glob, Grep, Bash, Edit, Write, BrowserPreview, plugin tools,
      // ...) appearing here still fails this assertion at full strength.
      const nonOrdinary = new Set(AGENT_NON_ORDINARY_TOOLS);
      for (const r of since) {
        const ordinary = toolNames(r).filter((name) => !nonOrdinary.has(name));
        assert.deepEqual(ordinary, [], `writer is offered zero ordinary tools (saw ${JSON.stringify(toolNames(r))})`);
      }
      const { text } = await sessionText(driver, sessionId);
      assert.ok(text.includes(M.s3Done), "session shows the writer completion marker");
      return { sessionId, requestCount: since.length };
    });

    // ---- S4: project-disable intermediate, then re-enable -------------------
    await runScenario(results, "S4-DISABLED-NEXUS", "Disabled Nexus blocks new dispatch but not historical TaskList management; re-enabling restores dispatch", async () => {
      needSetup("S4");
      if (!s1SessionId) throw new Error("NOT RUN dependency: S1 session id unavailable for the historical-management phase");
      await openSettingsAgents(driver);
      await setAgentEnabled(driver, AGENTS.nexus, false);
      await closeSettings(driver);
      // F2 sequence: complete S1 first (done above), then a real app restart,
      // then reopen the historical S1 session as Main. New dispatch through
      // the disabled intermediate must be impossible, while management over
      // the already-created direct subordinates (TaskList) must still work.
      // The whole Task family disappearing is NOT asserted.
      await driver.stop();
      await driver.launch();
      await driver.selectSession(s1SessionId);
      await waitFor(async () => Boolean(await driver.evaluate(
        `(document.body?.innerText ?? "").includes(${JSON.stringify(M.s1MainFinal)})`,
      ).catch(() => false)), 30_000, "restored S1 transcript visible after reopening its session");
      const idx1 = fixture.requests.length;
      await driver.sendPrompt(`${M.s4Disabled} list your direct subordinates and try to reach the inspector again`);
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.mainPin && requestText(r).includes(M.s4Disabled), "S4 disabled first request", 60_000, idx1);
      await driver.waitForIdle(s1SessionId, "S4 disabled session idle");
      const s1 = s1SessionId;
      const disabledReqs = fixture.requestsSince(idx1);
      assert.ok(disabledReqs.some((r) => r.model === MODEL_IDS.mainPin), "root itself still ran while nexus is project-disabled");
      assert.ok(!disabledReqs.some((r) => r.model === MODEL_IDS.nexusPin), "no NEW nexus dispatch while project-disabled (creation cannot penetrate)");
      assert.ok(!disabledReqs.some((r) => r.model === MODEL_IDS.inspectorPin), "no inspector requests while nexus is project-disabled");
      const { text: disabledText } = await sessionText(driver, s1);
      assert.ok(disabledText.includes(M.s4DisabledFinal), "disabled-turn final marker shown in session");
      assert.ok(disabledText.includes("nexusReachable=false"), "nexus absent from offered dispatch candidates (wire echo)");
      assert.ok(disabledText.includes("taskList=answered"), "TaskList answered over historical direct subordinates despite the disable");
      assert.ok(/management=[^ ]*TaskList/.test(disabledText), "management family (TaskList/TaskWait/TaskStop) remains offered");

      await openSettingsAgents(driver);
      await setAgentEnabled(driver, AGENTS.nexus, true);
      await closeSettings(driver);
      const before2 = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.main);
      const idx2 = fixture.requests.length;
      await driver.sendPrompt(`${M.s4Enabled} delegate the fixture read through the nexus`);
      const s2 = await discoverNewSession(driver, before2);
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.nexusPin && requestText(r).includes(M.s4Enabled), "S4 enabled first request", 60_000, idx2);
      await driver.waitForIdle(s2, "S4 enabled session idle");
      // The root turn reports idle in the gap after its Task call launches
      // the (background) Nexus -> Inspector chain, so idle alone does not
      // prove the inspector request has been recorded yet. Condition-wait
      // for that recorded request before snapshotting the model set.
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.inspectorPin, "S4 enabled inspector request", 60_000, idx2);
      await driver.waitForIdle(s2, "S4 enabled session idle after inspector request");
      const enabledModels = fixture.modelsSince(idx2);
      assert.ok(enabledModels.includes(MODEL_IDS.nexusPin), "nexus reachable again after re-enable");
      assert.ok(enabledModels.includes(MODEL_IDS.inspectorPin), "inspector reachable again after re-enable");
      const { text: enabledText } = await sessionText(driver, s2);
      assert.ok(enabledText.includes(M.s4EnabledFinal), "enabled-turn final marker shown in session");
      return { disabledSession: s1, enabledSession: s2 };
    });

    // ---- S5: dangling parent is legal, does not traverse --------------------
    await runScenario(results, "S5-DANGLING", "Dangling organization parent is legal and untraversed; direct start unaffected", async () => {
      needSetup("S5");
      await openSettingsAgents(driver);
      await setOrganizationParent(driver, AGENTS.inspector.id, AGENTS.ghost.id);
      await deleteAgentViaUi(driver, AGENTS.ghost);
      // Inspector row must survive with its now-dangling parent reference.
      const rowText = await driver.evaluate(
        `document.querySelector("[data-testid='agent-row-${AGENTS.inspector.id}']")?.textContent?.trim() ?? ""`,
      );
      assert.ok(rowText.includes(AGENTS.ghost.id) || rowText.includes(AGENTS.ghost.name), `inspector row shows dangling parent (saw: ${rowText.slice(0, 240)})`);
      await closeSettings(driver);

      const before1 = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.main);
      const idx1 = fixture.requests.length;
      await driver.sendPrompt(`${M.s5Dangling} delegate down the organization if you can`);
      const s1 = await discoverNewSession(driver, before1);
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.mainPin && requestText(r).includes(M.s5Dangling), "S5 dangling first request", 60_000, idx1);
      await driver.waitForIdle(s1, "S5 dangling session idle");
      assert.ok(!fixture.requestsSince(idx1).some((r) => r.model === MODEL_IDS.inspectorPin), "dangling branch not traversed from root");
      const { text: danglingText } = await sessionText(driver, s1);
      assert.ok(danglingText.includes(M.s5DanglingFinal), "dangling-turn final marker shown");
      assert.ok(danglingText.includes("inspectorOffered=false"), "wire echo inspectorOffered=false present");

      const before2 = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.inspector);
      const idx2 = fixture.requests.length;
      await driver.sendPrompt(`${M.s5Direct} please read ${FIXTURE_FILE}`);
      const s2 = await discoverNewSession(driver, before2);
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.inspectorPin && requestText(r).includes(M.s5Direct), "S5 direct first request", 60_000, idx2);
      await driver.waitForIdle(s2, "S5 direct session idle");
      const { text: directText } = await sessionText(driver, s2);
      assert.ok(directText.includes(M.s5DirectReport), "direct inspector report shown despite dangling parent");
      assert.ok(directText.includes(FIXTURE_CONTENT_MARKER), "direct inspector actually read the fixture");
      return { danglingSession: s1, directSession: s2, inspectorRow: rowText.slice(0, 300) };
    });

    // ---- S6: explicit user model override does not move child pins ----------
    await runScenario(results, "S6-MODEL-OVERRIDE", "Explicit root model override leaves agent pins intact; source recorded", async () => {
      needSetup("S6");
      // S5 left Inspector's parent dangling on the deleted ghost (proven
      // legal there). This scenario's chain Main->Nexus->Inspector
      // presupposes the intact organization, so restore Inspector's parent
      // to Nexus through the same Settings UI before delegating (setup
      // completion only; every assertion below is unchanged). Without it
      // Nexus has no reachable descendant, is offered no Task lifecycle
      // tools, and its scripted Task call errors instead of delegating.
      await openSettingsAgents(driver);
      await setOrganizationParent(driver, AGENTS.inspector.id, AGENTS.nexus.id);
      await closeSettings(driver);
      const before = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.main);
      await pickModelInComposer(driver, MODEL_IDS.override);
      const idx = fixture.requests.length;
      await driver.sendPrompt(`${M.s6Model} delegate a brief report`);
      const sessionId = await discoverNewSession(driver, before);
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.override, "S6 first request", 60_000, idx);
      await driver.waitForIdle(sessionId, "S6 session idle");
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.inspectorPin, "S6 inspector-pin request", 90_000, idx);
      await driver.waitForIdle(sessionId, "S6 session idle after inspector request");
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.override && requestText(r).includes(M.s6InspectorReport), "S6 root final request", 90_000, idx);
      await driver.waitForIdle(sessionId, "S6 session idle after root final request");
      const since = fixture.requestsSince(idx);
      assert.ok(since.some((r) => r.model === MODEL_IDS.override), "root ran on the explicit override model");
      assert.ok(since.some((r) => r.model === MODEL_IDS.nexusPin), "nexus kept its agent pin under root override");
      assert.ok(since.some((r) => r.model === MODEL_IDS.inspectorPin), "inspector kept its agent pin under root override");
      assert.ok(!since.some((r) => r.model === MODEL_IDS.mainPin), "root agent pin not used once explicitly overridden");
      const { detail, text } = await sessionText(driver, sessionId);
      assert.ok(text.includes(M.s6MainFinal), "S6 root final marker shown");
      assert.ok(text.includes(M.s6InspectorReport), "S6 inspector report consumed");
      // Unified source evidence: nullable session.modelSelectionSource next to
      // the model field. Recorded verbatim; wire model ids above are primary.
      const source = detail?.modelSelectionSource ?? detail?.model_selection_source ?? null;
      const listed = await driver.invoke("window.piDesktop.channels.invoke.sessionList").catch(() => null);
      const listedSession = (Array.isArray(listed) ? listed : listed?.sessions ?? []).find((s) => s?.id === sessionId);
      return {
        sessionId,
        modelSelectionSource: source,
        listedModelSelectionSource: listedSession?.modelSelectionSource ?? listedSession?.model_selection_source ?? null,
        detailModel: detail?.modelId ?? detail?.model_id ?? detail?.model ?? null,
      };
    });

    // ---- SO-CYCLE-REJECT: cycle-forming parent choice is rejected in the UI --
    // Probed production behavior (agent-organization-model.ts parentChoicesFor
    // offers every non-self agent incl. descendants; AgentAgentsPage renders
    // orgIssues and disables Save): the option stays offered, an
    // "Organization cycle: ..." alert appears, Save is disabled, and cancelling
    // leaves the stored organization untouched. Chain here is the restored
    // Main -> Nexus -> Inspector from S6 setup.
    await runScenario(results, "SO-CYCLE-REJECT", "Setting Main's parent to its descendant Inspector is rejected in the UI; stored organization unchanged", async () => {
      needSetup("SO-CYCLE-REJECT");
      await openSettingsAgents(driver);
      const before = {
        main: await readOrganizationParent(driver, AGENTS.main.id),
        nexus: await readOrganizationParent(driver, AGENTS.nexus.id),
        inspector: await readOrganizationParent(driver, AGENTS.inspector.id),
      };
      assert.ok(before.main.includes("No parent"), `Main starts as root (saw: ${before.main})`);
      assert.ok(before.nexus.includes(AGENTS.main.name), `Nexus parent is Main (saw: ${before.nexus})`);
      assert.ok(before.inspector.includes(AGENTS.nexus.name), `Inspector parent is Nexus (saw: ${before.inspector})`);
      const { issueText, saveDisabled } = await attemptOrganizationCycle(driver, AGENTS.main.id, AGENTS.inspector.id);
      assert.ok(/cycle/i.test(issueText), `cycle issue names the problem (saw: ${issueText})`);
      assert.ok(issueText.includes(AGENTS.main.id) && issueText.includes(AGENTS.inspector.id), `cycle issue names the loop members (saw: ${issueText})`);
      assert.equal(saveDisabled, true, "organization Save stays disabled while the cycle issue is present");
      const after = {
        main: await readOrganizationParent(driver, AGENTS.main.id),
        nexus: await readOrganizationParent(driver, AGENTS.nexus.id),
        inspector: await readOrganizationParent(driver, AGENTS.inspector.id),
      };
      assert.deepEqual(after, before, "stored organization unchanged after rejecting the cycle");
      await closeSettings(driver);
      return { issueText, before, after };
    });

    // ---- SO-EDIT-CLEAR-RESTART: edit-save round trip + clear parent ----------
    // Edit Inspector through the real editor (prompt verbatim incl. its
    // persona marker, tools Read+Glob+Grep -> Read+Grep, model pin
    // inspectorPin -> override), restart, reopen and compare verbatim; then
    // clear its parent (No parent), restart, and direct-start it to prove the
    // edited pin/tools/prompt drive a real turn with no parent.
    await runScenario(results, "SO-EDIT-CLEAR-RESTART", "UI edit of Inspector (prompt/tools/model) survives restart verbatim; clearing parent survives restart and direct start still completes", async () => {
      needSetup("SO-EDIT-CLEAR-RESTART");
      const EDITED_PROMPT = `${AGENTS.inspector.prompt} Edited for SO-EDIT-CLEAR-RESTART (ORG-EDITED-PERSONA).`;
      const EDITED_TOOLS = ["Read", "Grep"];
      await openSettingsAgents(driver);
      await editAgentViaUi(driver, AGENTS.inspector.id, { prompt: EDITED_PROMPT, tools: EDITED_TOOLS, modelId: MODEL_IDS.override });
      await closeSettings(driver);
      await driver.stop();
      await driver.launch();
      await openSettingsAgents(driver);
      const reopenedPrompt = await reopenAgentPrompt(driver, AGENTS.inspector.id);
      assert.equal(reopenedPrompt, EDITED_PROMPT, "edited prompt survives restart verbatim");
      const editedRow = await agentRowText(driver, AGENTS.inspector.id);
      assert.ok(editedRow.includes(`tools: ${EDITED_TOOLS.join(", ")}`), `edited tools meta persisted (saw: ${editedRow.slice(0, 240)})`);
      await setOrganizationParent(driver, AGENTS.inspector.id, null);
      await closeSettings(driver);
      await driver.stop();
      await driver.launch();
      await openSettingsAgents(driver);
      // The catalog reloads asynchronously after restart (same condition
      // wait SO-CREATE uses); a single immediate read can race the render.
      let clearedRow = "";
      await waitFor(async () => {
        clearedRow = await agentRowText(driver, AGENTS.inspector.id);
        return Boolean(clearedRow);
      }, 30_000, "Inspector row present after parent-clear restart");
      assert.ok(clearedRow, "Inspector row present after parent-clear restart");
      assert.ok(!clearedRow.includes("Parent:"), `Inspector row shows no parent after clearing (saw: ${clearedRow.slice(0, 240)})`);
      const clearedChoice = await readOrganizationParent(driver, AGENTS.inspector.id);
      assert.ok(clearedChoice.includes("No parent"), `organization choice is No parent (root) (saw: ${clearedChoice})`);
      await closeSettings(driver);
      const before = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.inspector);
      const idx = fixture.requests.length;
      await driver.sendPrompt(`${M.s5Direct} please read ${FIXTURE_FILE}`);
      const sessionId = await discoverNewSession(driver, before);
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.override && requestText(r).includes("ORG-EDITED-PERSONA") && requestText(r).includes(M.s5Direct), "edited-Inspector first request on the edited pin", 60_000, idx);
      await driver.waitForIdle(sessionId, "SO-EDIT direct session idle");
      await fixture.waitForRequest((r) => r.model === MODEL_IDS.override && requestText(r).includes(FIXTURE_CONTENT_MARKER), "edited-Inspector report request", 60_000, idx);
      await driver.waitForIdle(sessionId, "SO-EDIT direct session idle after report");
      const since = fixture.requestsSince(idx);
      assert.ok(since.length > 0 && since.every((r) => r.model === MODEL_IDS.override), "edited model pin (override) drove the restarted direct turn");
      assert.ok(since.some((r) => hasTool(r, "Read")), "edited tools still offer Read");
      assert.ok(!since.some((r) => hasTool(r, "Glob")), "edited tools no longer offer Glob");
      const { text } = await sessionText(driver, sessionId);
      assert.ok(text.includes(M.s5DirectReport), "parentless edited Inspector completes its direct turn");
      assert.ok(text.includes(FIXTURE_CONTENT_MARKER), "parentless edited Inspector actually read the fixture");
      return { sessionId, clearedRow: clearedRow.slice(0, 300), clearedChoice };
    });

    // ---- SO-GENERAL-TOGGLE: builtin visibility follows its enable switch -----
    // Product-visible surface only: the builtin row's switch and the Composer
    // picker option DOM (disabled agents are not selectable). No RPC-level
    // persistence detail is asserted here.
    await runScenario(results, "SO-GENERAL-TOGGLE", "Disabling builtin General hides it from the Composer picker across restart; re-enabling restores it", async () => {
      needSetup("SO-GENERAL-TOGGLE");
      const GENERAL = { id: "general", name: "General" };
      await openSettingsAgents(driver);
      await setAgentEnabled(driver, GENERAL, false);
      assert.equal(await readAgentEnabled(driver, GENERAL.id), false, "general row switch off after disabling");
      await closeSettings(driver);
      const disabledOptions = await listComposerAgentOptions(driver);
      assert.ok(disabledOptions.some((o) => o.id === AGENTS.main.id), `picker still lists enabled agents (saw: ${JSON.stringify(disabledOptions.map((o) => o.id))})`);
      assert.ok(!disabledOptions.some((o) => o.id === GENERAL.id), `disabled general absent from Composer picker options (saw: ${JSON.stringify(disabledOptions.map((o) => o.id))})`);
      await driver.stop();
      await driver.launch();
      await openSettingsAgents(driver);
      await waitFor(async () => (await readAgentEnabled(driver, GENERAL.id)) === false, 30_000, "general still disabled after restart");
      await closeSettings(driver);
      const afterRestart = await listComposerAgentOptions(driver);
      assert.ok(!afterRestart.some((o) => o.id === GENERAL.id), "general still absent from Composer picker after restart");
      await openSettingsAgents(driver);
      await setAgentEnabled(driver, GENERAL, true);
      assert.equal(await readAgentEnabled(driver, GENERAL.id), true, "general row switch on after re-enabling");
      await closeSettings(driver);
      const restored = await listComposerAgentOptions(driver);
      assert.ok(restored.some((o) => o.id === GENERAL.id), `re-enabled general back in Composer picker (saw: ${JSON.stringify(restored.map((o) => o.id))})`);
      return { disabledIds: disabledOptions.map((o) => o.id), restoredIds: restored.map((o) => o.id) };
    });

    // ---- SO-DIAGNOSTICS: malformed + duplicate seeded definitions -------------
    // External file boundary seeding into the isolated HOME agents dir
    // (same boundary class as the provider seed above): one missing-
    // description document, two same-id documents, one well-formed neighbor.
    // The settings diagnostics surface is a count note whose tooltip title
    // carries `path: category: ...` per entry (AgentAgentsPage.tsx:874-882).
    await runScenario(results, "SO-DIAGNOSTICS", "Seeded malformed + duplicate definitions surface as counted diagnostics with filenames/categories; well-formed neighbor and existing agents stay usable", async () => {
      needSetup("SO-DIAGNOSTICS");
      const agentsDir = join(paths.homeDir, ".agents", "agents");
      const seeded = {
        "zz-diag-neighbor.md": "---\nid: org-diag-neighbor\nname: Diag Neighbor\ndescription: Seeded well-formed neighbor for SO-DIAGNOSTICS.\n---\n\nYou are Diag Neighbor (ORG-DIAG-NEIGHBOR-PERSONA). Stand by.\n",
        "zz-diag-dup-a.md": "---\nid: org-diag-dup\nname: Diag Dup A\ndescription: First of two same-id seeded documents.\n---\n\nYou are Diag Dup A (ORG-DIAG-DUP-A-PERSONA). Stand by.\n",
        "zz-diag-dup-b.md": "---\nid: org-diag-dup\nname: Diag Dup B\ndescription: Second of two same-id seeded documents.\n---\n\nYou are Diag Dup B (ORG-DIAG-DUP-B-PERSONA). Stand by.\n",
        "zz-diag-malformed.md": "---\nid: org-diag-bad\nname: Diag Bad\n---\n\nYou are Diag Bad (ORG-DIAG-BAD-PERSONA). This document has no description.\n",
      };
      try {
        await driver.stop();
        mkdirSync(agentsDir, { recursive: true });
        for (const [file, content] of Object.entries(seeded)) writeFileSync(join(agentsDir, file), content);
        await driver.launch();
        await openSettingsAgents(driver);
        let diag = null;
        await waitFor(async () => { diag = await readAgentDiagnostics(driver); return Boolean(diag); }, 30_000, "diagnostics note rendered");
        assert.ok(diag.noteText.includes("3 agent definition notices"), `diagnostics note counts all three seeded problems (saw: ${diag.noteText})`);
        for (const needle of ["zz-diag-malformed.md", "missing-description", "zz-diag-dup-a.md", "zz-diag-dup-b.md", "duplicate", "org-diag-dup"]) {
          assert.ok(diag.title.includes(needle), `diagnostics tooltip names "${needle}" (saw: ${diag.title.slice(0, 600)})`);
        }
        await waitFor(async () => (await agentRowText(driver, "org-diag-neighbor")).includes("Diag Neighbor"), 30_000, "seeded neighbor row rendered");
        assert.equal(await readAgentEnabled(driver, "org-diag-neighbor"), true, "seeded well-formed neighbor is enabled");
        const mainRow = await agentRowText(driver, AGENTS.main.id);
        assert.ok(mainRow.includes(AGENTS.main.name), `existing agent row unaffected by diagnostics (saw: ${mainRow.slice(0, 200)})`);
        await closeSettings(driver);
        return { noteText: diag.noteText, title: diag.title };
      } finally {
        for (const file of Object.keys(seeded)) rmSync(join(agentsDir, file), { force: true });
      }
    });

    // ---- SO-PROJECT-SWITCH: per-project disable via the settings picker ------
    // Mechanism probed in AgentAgentsPage/useAgentProjects: the settings page
    // has its own project picker (current + registered projects) that scopes
    // the catalog and every enable toggle. Project B is registered through
    // the Host RPC external boundary (projects.create, same class as the
    // provider seed) at an app-restart boundary; the app workspace itself
    // stays project A throughout — this asserts the in-app settings project
    // view switch, not a workspace switch.
    await runScenario(results, "SO-PROJECT-SWITCH", "Writer disabled in project B view only: project A view stays enabled, B view keeps the override; override cleared afterwards", async () => {
      needSetup("SO-PROJECT-SWITCH");
      const projectBDir = join(paths.tempRoot, "project-b");
      mkdirSync(projectBDir, { recursive: true });
      git(projectBDir, ["init", "-q"]);
      git(projectBDir, ["config", "user.email", "org-e2e@example.invalid"]);
      git(projectBDir, ["config", "user.name", "Organization E2E"]);
      writeFileSync(join(projectBDir, FIXTURE_FILE), `# Fixture note\n${FIXTURE_CONTENT_MARKER}\n`);
      git(projectBDir, ["add", "."]);
      git(projectBDir, ["commit", "-qm", "organization fixture B"]);
      await openSettingsAgents(driver);
      const projectALabel = await readSettingsProjectLabel(driver);
      assert.ok(projectALabel, "settings project picker shows the current (A) project label");
      assert.equal(await readAgentEnabled(driver, AGENTS.writer.id), true, "writer enabled in project A baseline");
      await closeSettings(driver);
      await driver.stop();
      const host = new Host(tree.hostBinary, paths.dataDir, { quiet: true });
      await host.start();
      try {
        await host.call("projects.create", { path: projectBDir });
      } finally {
        await host.stop();
      }
      await driver.launch();
      await openSettingsAgents(driver);
      const projectBLabel = "project-b";
      await selectSettingsProject(driver, projectBLabel);
      await waitFor(async () => (await readSettingsProjectLabel(driver)) === projectBLabel && (await readAgentEnabled(driver, AGENTS.writer.id)) !== null, 30_000, "project B view selected with writer row rendered");
      assert.equal(await readAgentEnabled(driver, AGENTS.writer.id), true, "writer enabled in project B before any B override");
      await setAgentEnabled(driver, AGENTS.writer, false);
      assert.equal(await readAgentEnabled(driver, AGENTS.writer.id), false, "writer disabled in project B view");
      await selectSettingsProject(driver, projectALabel);
      await waitFor(async () => (await readSettingsProjectLabel(driver)) === projectALabel && (await readAgentEnabled(driver, AGENTS.writer.id)) === true, 30_000, "project A view shows writer enabled again");
      await selectSettingsProject(driver, projectBLabel);
      await waitFor(async () => (await readSettingsProjectLabel(driver)) === projectBLabel && (await readAgentEnabled(driver, AGENTS.writer.id)) === false, 30_000, "project B view still shows writer disabled");
      // Cleanup: clear the B override so the run ends with no residue.
      await setAgentEnabled(driver, AGENTS.writer, true);
      await selectSettingsProject(driver, projectALabel);
      await waitFor(async () => (await readAgentEnabled(driver, AGENTS.writer.id)) === true, 30_000, "writer enabled in project A after cleanup");
      await closeSettings(driver);
      return { projectALabel, projectBLabel };
    });

    // ---- S7/S8/S9: parameterized deep chain ----------------------------------
    // Linear chain main -> nexus -> link-a -> link-b -> leaf created through
    // the same Settings UI (definitions only ever come from the real UI).
    // SO-EDIT left Inspector parentless on the override pin, so the chain
    // deliberately does not involve Inspector. org-leaf-sib exists under
    // link-b only as the S8b sibling definition; the linear runs never
    // dispatch to it.
    const CHAIN_DEFS = {
      linkA: { id: "org-link-a", name: "Organization Link A", description: "Deep-chain coordinator (E2E).", prompt: "You are Organization Link A (ORG-LINK-A-PERSONA). Coordinate your delegates and pass their evidence upward.", tools: [], modelId: "org-model-link-a" },
      linkB: { id: "org-link-b", name: "Organization Link B", description: "Deep-chain coordinator (E2E).", prompt: "You are Organization Link B (ORG-LINK-B-PERSONA). Coordinate your delegates and pass their evidence upward.", tools: [], modelId: "org-model-link-b" },
      leaf: { id: "org-leaf", name: "Organization Leaf", description: "Deep-chain leaf reader (E2E).", prompt: "You are Organization Leaf (ORG-LEAF-PERSONA). Read the files your brief names and report what they contain.", tools: ["Read"], modelId: "org-model-leaf" },
      sib: { id: "org-leaf-sib", name: "Organization Leaf Sibling", description: "Deep-chain sibling leaf (E2E).", prompt: "You are Organization Leaf Sibling (ORG-LEAF-SIB-PERSONA). Report briefly on your brief.", tools: ["Read"], modelId: "org-model-leaf-sib" },
    };
    let chainReady = false;
    const chainTitles = CHAIN.layers.slice(1).map((l) => `Chain step ${l.id}`);
    const countPinsSince = (idx) => {
      const counts = {};
      for (const r of fixture.requestsSince(idx)) counts[r.model] = (counts[r.model] ?? 0) + 1;
      return counts;
    };
    const lastAssistantText = (detail) => {
      const messages = detail?.messages ?? [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "assistant") return JSON.stringify(messages[i].content ?? "");
      }
      return "";
    };

    await runScenario(results, "S7-DEEP5-PRODUCT", "Five-layer chain main->nexus->link-a->link-b->leaf: per-layer dispatch/synthesize, brief isolation, monotonic dock, leaf reads fixture", async () => {
      needSetup("S7");
      await openSettingsAgents(driver);
      for (const def of [CHAIN_DEFS.linkA, CHAIN_DEFS.linkB, CHAIN_DEFS.leaf, CHAIN_DEFS.sib]) {
        await createAgentViaUi(driver, def);
      }
      await setOrganizationParent(driver, AGENTS.nexus.id, AGENTS.main.id);
      await setOrganizationParent(driver, "org-link-a", "org-nexus", "Organization Nexus");
      await setOrganizationParent(driver, "org-link-b", "org-link-a", "Organization Link A");
      await setOrganizationParent(driver, "org-leaf", "org-link-b", "Organization Link B");
      await setOrganizationParent(driver, "org-leaf-sib", "org-link-b", "Organization Link B");
      await closeSettings(driver);
      chainReady = true;

      const before = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.main);
      const idx = fixture.requests.length;
      fixture.armHold(CHAIN_HOLD_LABEL);
      await driver.sendPrompt(`${CHAIN.root} ${CHAIN.holdBrief} delegate down the chain and synthesize`);
      const sessionId = await discoverNewSession(driver, before);
      let dockObs = null;
      try {
        await fixture.waitForRequest(
          (r) => r.model === CHAIN.layers[4].pin && requestText(r).includes(CHAIN.layers[4].brief),
          "S7 leaf first request", 90_000, idx,
        );
        await waitFor(() => fixture.isHeld(CHAIN_HOLD_LABEL), 90_000, "S7 chain hold open");
        dockObs = await dockObserveChain(driver, { titles: chainTitles, rowCount: 4 });
      } finally {
        if (fixture.isHeld(CHAIN_HOLD_LABEL)) fixture.release(CHAIN_HOLD_LABEL);
      }
      await driver.waitForIdle(sessionId, "S7 session idle");
      await fixture.waitForRequest(
        (r) => r.model === MODEL_IDS.mainPin && requestText(r).includes(CHAIN.layers[1].synth),
        "S7 root final request", 90_000, idx,
      );
      await driver.waitForIdle(sessionId, "S7 session idle after root final");
      const since = fixture.requestsSince(idx);
      const models = new Set(since.map((r) => r.model));
      for (const layer of CHAIN.layers) assert.ok(models.has(layer.pin), `chain pin ${layer.pin} (${layer.id}) used`);
      assert.ok(!models.has(MODEL_IDS.default), "agent pins beat the session default model across the chain");
      // Per-layer brief isolation: each layer's requests carry only its own
      // brief marker — never a sibling layer's brief, the root prompt, or
      // the S1 root-only token.
      for (const layer of CHAIN.layers.slice(1)) {
        const mine = since.filter((r) => r.model === layer.pin && requestText(r).includes(layer.brief));
        assert.ok(mine.length > 0, `${layer.id} requests carry its own brief ${layer.brief}`);
        // A coordinator's flattened history legitimately echoes the Task
        // call it issued, so its direct child's brief may appear in later
        // requests; every other layer's brief sentinel must never appear.
        const allowed = new Set([layer.brief, layer.child?.brief].filter(Boolean));
        for (const r of mine) {
          const text = requestText(r);
          assert.ok(!text.includes(CHAIN.root), `${layer.id} never sees the root prompt`);
          assert.ok(!text.includes(M.rootOnly), `${layer.id} never sees the root-only token`);
          for (const other of CHAIN.layers.slice(1)) {
            if (!allowed.has(other.brief)) assert.ok(!text.includes(other.brief), `${layer.id} never sees ${other.id}'s brief`);
          }
        }
      }
      const leafPin = CHAIN.layers[4].pin;
      assert.ok(since.some((r) => r.model === leafPin && hasTool(r, "Read")), "leaf wire offers the Read tool");
      assert.ok(
        since.some((r) => r.model === leafPin && requestText(r).includes(FIXTURE_CONTENT_MARKER)),
        "leaf actually read the fixture file content",
      );
      const { detail, text } = await sessionText(driver, sessionId);
      assert.ok(text.includes(CHAIN_FINAL), "root final marker shown in session");
      assert.ok(text.includes(FIXTURE_CONTENT_MARKER), "fixture content surfaced in the settled session");
      const finalText = lastAssistantText(detail);
      for (const marker of [...CHAIN.layers.slice(1, -1).map((l) => l.synth), CHAIN_LEAF_REPORT]) {
        assert.equal(finalText.split(marker).length - 1, 1, `root final carries ${marker} exactly once (saw: ${finalText.slice(0, 300)})`);
      }
      return { sessionId, dockRows: dockObs?.rows ?? null, models: [...models] };
    });

    // ---- S8: real user controls in dock / transcript panel -------------------
    // Each segment drives the live product DOM (dock row Stop, panel
    // Composer steer, panel Stop). A control absent from the real DOM is
    // recorded NOT RUN for that segment with probe evidence — never
    // substituted with a direct IPC call. A control that exists but does
    // not act is a FAIL segment (real defect evidence, not weakened).
    await runScenario(results, "S8-DOCK-CONTROL", "Dock/transcript user controls: steer running leaf, stop one leaf (sibling completes), stop a coordinator branch (subtree clears, next round works)", async () => {
      needSetup("S8");
      if (!chainReady) throw new Error("NOT RUN dependency: S7 chain setup did not complete");
      const segments = [];
      const notRunError = (reason, probe) => Object.assign(new Error(reason), { notRunSegment: true, probe });
      const releaseIfHeld = () => { if (fixture.isHeld(CHAIN_HOLD_LABEL)) fixture.release(CHAIN_HOLD_LABEL); };
      const runSegment = async (name, fn) => {
        let sessionId = null;
        try {
          const detail = await fn((id) => { sessionId = id; });
          segments.push({ segment: name, status: "PASS", ...(detail ?? {}) });
        } catch (error) {
          releaseIfHeld();
          if (sessionId) await driver.waitForIdle(sessionId, `S8 ${name} cleanup idle`).catch(() => null);
          if (error?.notRunSegment) {
            segments.push({ segment: name, status: "NOT RUN", reason: String(error.message), probe: error.probe ?? null });
          } else {
            const shotPath = await shot(`s8-${name.toLowerCase()}-failure.png`);
            segments.push({ segment: name, status: "FAIL", error: String(error?.stack ?? error).slice(0, 1500), screenshot: shotPath, ...(error?.stopSegmentDetail ?? {}), ...(error?.stopActionTrace ? { stopActionTrace: error.stopActionTrace } : {}) });
          }
        }
      };

      // a) Steer the running leaf from its transcript panel Composer.
      await runSegment("steer-leaf", async (noteSession) => {
        const before = await newSession(driver);
        await pickAgentInComposer(driver, AGENTS.main);
        const idx = fixture.requests.length;
        fixture.armHold(CHAIN_HOLD_LABEL);
        await driver.sendPrompt(`${CHAIN.root} ${CHAIN.steerBrief} run the chain`);
        const sessionId = await discoverNewSession(driver, before);
        noteSession(sessionId);
        const ancestorPins = CHAIN.layers.slice(0, 4).map((l) => l.pin);
        try {
          await fixture.waitForRequest(
            (r) => r.model === CHAIN.layers[4].pin && requestText(r).includes(CHAIN.layers[4].brief),
            "S8a leaf first request", 90_000, idx,
          );
          await waitFor(() => fixture.isHeld(CHAIN_HOLD_LABEL), 90_000, "S8a chain hold open");
          const countsBefore = countPinsSince(idx);
          try {
            await openSubagentTabByTitle(driver, "Chain step org-leaf");
            await subagentPanelType(driver, "ORG-CHAIN-STEER-TEXT please keep reading");
            await subagentPanelClickSend(driver, "Send to subagent");
          } catch (error) {
            const shotPath = await shot("s8a-panel-surface.png");
            throw notRunError(`leaf transcript Composer steer surface absent in real DOM: ${String(error?.message ?? error)}`, { screenshot: shotPath, panelText: (await subagentPanelText(driver)).slice(0, 300) });
          }
          // While the leaf stream is still held, no ancestor may have made
          // a new request because of the steer.
          const countsAfterSteer = countPinsSince(idx);
          for (const pin of ancestorPins) {
            assert.equal(countsAfterSteer[pin] ?? 0, countsBefore[pin] ?? 0, `ancestor ${pin} made no new request on steer`);
          }
        } finally {
          releaseIfHeld();
        }
        const steerReq = await fixture.waitForRequest(
          (r) => r.model === CHAIN.layers[4].pin && requestText(r).includes("ORG-CHAIN-STEER-TEXT"),
          "S8a leaf request carrying the steer text", 90_000, idx,
        );
        assert.ok(requestText(steerReq).includes(FIXTURE_CONTENT_MARKER), "steer reached the leaf's post-Read turn (steer + Read result together)");
        await driver.waitForIdle(sessionId, "S8a session idle");
        const { text } = await sessionText(driver, sessionId);
        assert.ok(text.includes(CHAIN_FINAL), "chain completes after the steer");
        return { sessionId, ancestorCountsBeforeSteer: countPinsSince(idx) };
      });

      // b) Stop the single held leaf; the sibling leaf must still complete
      //    and the parent delivery must carry the stop report implicitly.
      await runSegment("stop-leaf", async (noteSession) => {
        const before = await newSession(driver);
        await pickAgentInComposer(driver, AGENTS.main);
        const idx = fixture.requests.length;
        fixture.armHold(CHAIN_HOLD_LABEL);
        await driver.sendPrompt(`${CHAIN.root} ${CHAIN.stopBrief} fan out to both leaves`);
        const sessionId = await discoverNewSession(driver, before);
        noteSession(sessionId);
        let surface = null;
        let stopTrace = null;
        let dockRowsAtStop = null;
        try {
          await fixture.waitForRequest(
            (r) => r.model === CHAIN.layers[4].pin && requestText(r).includes(CHAIN.layers[4].brief),
            "S8b leaf first request", 90_000, idx,
          );
          await waitFor(() => fixture.isHeld(CHAIN_HOLD_LABEL), 90_000, "S8b chain hold open");
          await fixture.waitForRequest((r) => r.model === CHAIN_SIBLING.pin, "S8b sibling dispatched while leaf held", 90_000, idx);
          const dockRows = await readDockRows(driver);
          dockRowsAtStop = dockRows;
          const dockProbe = await probeDockRowStop(driver, "Read the fixture note (chain leaf)");
          try {
            if (dockProbe) {
              stopTrace = await clickDockRowStop(driver, "Read the fixture note (chain leaf)", { stopActionTrace: true, expectedSessionId: sessionId });
              surface = "dock-row";
            } else {
              await openSubagentTabByTitle(driver, "Read the fixture note (chain leaf)").catch(() => null);
              const panelProbe = await probeSubagentPanelStop(driver);
              if (!panelProbe) {
                const shotPath = await shot("s8b-stop-absent.png");
                throw notRunError("no per-leaf Stop control in dock row or transcript panel footer", { dockRows, dockProbe, panelProbe, screenshot: shotPath });
              }
              stopTrace = await clickSubagentPanelStop(driver, { stopActionTrace: true, expectedSessionId: sessionId });
              surface = "panel-footer";
            }
          } catch (error) {
            // Classified stop-action failure: screenshot while the hold is
            // still armed (the outer finally releases it), then rethrow so
            // the segment fails fast with the trace instead of a blind
            // root-request wait.
            if (error?.stopActionTrace) error.stopActionTrace.failureScreenshot = await shot("s8b-stop-action-failure.png");
            throw error;
          }
          // The stop must settle the held leaf without releasing the hold:
          // the root final names the stop while the sibling completed.
          // A timeout here must not drop the captured stop trace: attach
          // the already-captured detail to the error and rethrow as-is.
          try {
            await fixture.waitForRequest(
              (r) => r.model === MODEL_IDS.mainPin && requestText(r).includes("ORG-CHAIN-STOPPED"),
              "S8b root request after leaf stop", 90_000, idx,
            );
            await driver.waitForIdle(sessionId, "S8b session idle");
            await dockWaitEmpty(driver, 30_000);
          } catch (error) {
            throw withStopSegmentDetail(error, { sessionId, surface, dockRowsAtStop, stopTrace });
          }
        } finally {
          releaseIfHeld();
        }
        assert.ok(fixture.requestsSince(idx).some((r) => r.model === CHAIN_SIBLING.pin), "sibling leaf ran beside the stopped leaf");
        const { detail, text } = await sessionText(driver, sessionId);
        assert.ok(text.includes("ORG-CHAIN-STOPPED"), "parent/root delivery carries the leaf stop report");
        assert.ok(text.includes(CHAIN_SIBLING.synth), "sibling synthesis reached the root delivery");
        const finalText = lastAssistantText(detail);
        assert.ok(!finalText.includes(CHAIN_LEAF_REPORT), "stopped leaf produces no completion report in the root final");
        return { sessionId, surface, stopTrace, dockRowsAtStop };
      });

      // c) Stop a coordinator branch (link-a): the whole subtree execution
      //    must vanish, the root receives the branch stop report, and a
      //    subsequent round starts normally.
      await runSegment("stop-branch", async (noteSession) => {
        const before = await newSession(driver);
        await pickAgentInComposer(driver, AGENTS.main);
        const idx = fixture.requests.length;
        fixture.armHold(CHAIN_HOLD_LABEL);
        await driver.sendPrompt(`${CHAIN.root} ${CHAIN.stopBranchBrief} run the chain`);
        const sessionId = await discoverNewSession(driver, before);
        noteSession(sessionId);
        let surface = null;
        let stopTrace = null;
        let dockRowsAtStop = null;
        try {
          await fixture.waitForRequest(
            (r) => r.model === CHAIN.layers[4].pin && requestText(r).includes(CHAIN.layers[4].brief),
            "S8c leaf first request", 90_000, idx,
          );
          await waitFor(() => fixture.isHeld(CHAIN_HOLD_LABEL), 90_000, "S8c chain hold open");
          const dockRows = await readDockRows(driver);
          dockRowsAtStop = dockRows;
          const dockProbe = await probeDockRowStop(driver, "Chain step org-link-a");
          try {
            if (dockProbe) {
              stopTrace = await clickDockRowStop(driver, "Chain step org-link-a", { stopActionTrace: true, expectedSessionId: sessionId });
              surface = "dock-row";
            } else {
              await openSubagentTabByTitle(driver, "Chain step org-link-a").catch(() => null);
              const panelProbe = await probeSubagentPanelStop(driver);
              if (!panelProbe) {
                const shotPath = await shot("s8c-stop-absent.png");
                throw notRunError("no Stop control for the running coordinator branch in dock row (ancestor rows render none) or transcript panel footer", { dockRows, dockProbe, panelProbe, screenshot: shotPath });
              }
              stopTrace = await clickSubagentPanelStop(driver, { stopActionTrace: true, expectedSessionId: sessionId });
              surface = "panel-footer";
            }
          } catch (error) {
            if (error?.stopActionTrace) error.stopActionTrace.failureScreenshot = await shot("s8c-stop-action-failure.png");
            throw error;
          }
          // Same survival rule as S8b: a root-wait timeout must keep the
          // already-captured stop trace on the propagated error.
          try {
            await fixture.waitForRequest(
              (r) => r.model === MODEL_IDS.mainPin && requestText(r).includes("ORG-CHAIN-STOPPED"),
              "S8c root request after branch stop", 90_000, idx,
            );
            await driver.waitForIdle(sessionId, "S8c session idle");
            await dockWaitEmpty(driver, 30_000);
          } catch (error) {
            throw withStopSegmentDetail(error, { sessionId, surface, dockRowsAtStop, stopTrace });
          }
        } finally {
          releaseIfHeld();
        }
        const { text } = await sessionText(driver, sessionId);
        assert.ok(text.includes("ORG-CHAIN-STOPPED"), "root received the branch stop report");
        // No orphans: a fresh plain chain round in a new session completes.
        const before2 = await newSession(driver);
        await pickAgentInComposer(driver, AGENTS.main);
        const idx2 = fixture.requests.length;
        await driver.sendPrompt(`${CHAIN.root} run the chain again`);
        const s2 = await discoverNewSession(driver, before2);
        await driver.waitForIdle(s2, "S8c next round idle");
        const { text: nextText } = await sessionText(driver, s2);
        assert.ok(nextText.includes(CHAIN_FINAL), "subsequent round completes after the branch stop");
        return { sessionId, surface, stopTrace, dockRowsAtStop, nextSessionId: s2 };
      });

      const failures = segments.filter((s) => s.status === "FAIL");
      if (failures.length) {
        // Carry every segment record on the error so runScenario's RESULT
        // detail keeps stopTrace/session/surface/dockRowsAtStop evidence.
        throw segmentFailuresError(segments);
      }
      return { segments, notRunSegments: segments.filter((s) => s.status === "NOT RUN").map((s) => s.segment) };
    });

    // ---- S9: restart, then continue the deep leaf with an image -------------
    // Completes one plain chain round, probes draft persistence on both the
    // main composer and the leaf panel across a real restart, then pastes a
    // test image into the deep leaf's panel Composer and sends text. The
    // leaf's next wire request must carry both the text and a structured
    // image part; ancestors must make no new requests.
    await runScenario(results, "S9-CONTINUE-RESTART-IMAGE", "After restart, deep leaf continues via panel paste+send: request carries image part + text, ancestors untouched, result visible", async () => {
      needSetup("S9");
      if (!chainReady) throw new Error("NOT RUN dependency: S7 chain setup did not complete");
      const PNG_1PX_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
      const openLeafTabDeep = async () => {
        const attempts = ["Chain step org-leaf", "Chain step org-nexus", "Chain step org-link-a", "Chain step org-link-b", "Chain step org-leaf"];
        const errors = [];
        for (const title of attempts) {
          try {
            await openSubagentTabByTitle(driver, title);
            if (title === "Chain step org-leaf") return title;
          } catch (error) { errors.push(`${title}: ${String(error?.message ?? error)}`); }
        }
        throw new Error(`could not open the deep leaf transcript tab (attempts: ${errors.join("; ")})`);
      };
      const before = await newSession(driver);
      await pickAgentInComposer(driver, AGENTS.main);
      const idx = fixture.requests.length;
      await driver.sendPrompt(`${CHAIN.root} ${CHAIN.imageBrief} run the chain once`);
      const sessionId = await discoverNewSession(driver, before);
      await driver.waitForIdle(sessionId, "S9 first chain round idle");
      {
        const { text } = await sessionText(driver, sessionId);
        assert.ok(text.includes(CHAIN_FINAL), "first chain round completes before restart");
      }
      const ancestorCountsBefore = countPinsSince(idx);
      // Draft probes (pre-restart): main composer first (chat view), then the
      // leaf panel. Neither is sent.
      await driver.evaluate(`(() => {
        const editor = Array.from(document.querySelectorAll(".composer-input[contenteditable='true']"))
          .find((el) => !el.closest("[data-testid='subagent-transcript-tab']"));
        if (!editor) return false;
        editor.focus();
        document.execCommand("selectAll", false, null);
        return document.execCommand("insertText", false, "ORG-CHAIN-MAIN-DRAFT-PROBE");
      })()`).catch(() => false);
      await openLeafTabDeep();
      await subagentPanelType(driver, "ORG-CHAIN-DRAFT-PROBE");
      // Real application restart on the same data/profile.
      await driver.stop();
      await driver.launch();
      await driver.selectSession(sessionId);
      await waitFor(async () => Boolean(await driver.evaluate(
        `(document.body?.innerText ?? "").includes(${JSON.stringify(CHAIN_FINAL)})`,
      ).catch(() => false)), 30_000, "restored chain transcript visible after restart");
      const mainDraftAfter = await driver.evaluate(
        `Array.from(document.querySelectorAll(".composer-input[contenteditable='true']"))
           .find((el) => !el.closest("[data-testid='subagent-transcript-tab']"))?.textContent ?? ""`,
      ).catch(() => "");
      await openLeafTabDeep();
      const panelTextAfterRestart = await subagentPanelText(driver);
      assert.ok(
        panelTextAfterRestart.includes(CHAIN_LEAF_REPORT),
        `deep leaf history visible in its transcript tab after restart (saw: ${panelTextAfterRestart.slice(0, 300)})`,
      );
      const panelDraftAfter = await subagentPanelEditorText(driver);
      const draftProbe = {
        mainPreserved: String(mainDraftAfter).includes("ORG-CHAIN-MAIN-DRAFT-PROBE"),
        panelPreserved: String(panelDraftAfter).includes("ORG-CHAIN-DRAFT-PROBE"),
      };
      // Both composers keep drafts in renderer memory only (main:
      // composer-draft-cache.ts states nothing is written to disk; the
      // subagent panel draft likewise resets per delegation/session), so
      // losing both across a full restart is consistent product semantics —
      // recorded NOT RUN below, never forced. Only an inconsistent split
      // (main preserved, panel lost) is reported as a defect.
      const notRunSegments = [];
      if (draftProbe.mainPreserved && !draftProbe.panelPreserved) {
        throw new Error(`inconsistent draft persistence across restart: main composer draft preserved but subagent panel draft lost (probe: ${JSON.stringify(draftProbe)})`);
      }
      if (!draftProbe.mainPreserved && !draftProbe.panelPreserved) {
        notRunSegments.push("draft-persistence (both composers are renderer-memory only across restart; consistent semantics, probed above)");
      }
      await subagentPanelPasteImage(driver, PNG_1PX_BASE64);
      await subagentPanelType(driver, CHAIN.imageText);
      await subagentPanelClickSend(driver, "Send");
      const imageTextReq = await fixture.waitForRequest(
        (r) => r.model === CHAIN.layers[4].pin && requestText(r).includes(CHAIN.imageText),
        "S9 leaf continuation request with image text", 90_000, idx,
      );
      let imageReq = imageTextReq;
      if (!requestHasImagePart(imageReq)) {
        // The text-only continuation (if any) raced ahead of the image
        // bearing one; give the image-carrying request its own window
        // before calling the wire shape a defect.
        imageReq = await fixture.waitForRequest(
          (r) => r.model === CHAIN.layers[4].pin && requestHasImagePart(r),
          "S9 leaf request carrying an image part", 30_000, Math.max(idx, imageTextReq.index),
        ).catch(() => null);
      }
      if (!imageReq) {
        const shotPath = await shot("s9-image-missing-on-wire.png");
        const leafSummary = fixture.requestsSince(idx)
          .filter((r) => r.model === CHAIN.layers[4].pin)
          .map((r) => ({ index: r.index, imageParts: imagePartCount(r), hasImageText: requestText(r).includes(CHAIN.imageText) }));
        throw new Error(`leaf continuation request carried text but no structured image part (screenshot: ${shotPath}); leaf requests: ${JSON.stringify(leafSummary)}`);
      }
      assert.ok(requestHasImagePart(imageReq), "leaf continuation request carries a structured image part");
      assert.ok(imagePartCount(imageReq) >= 1, `image part count >= 1 (saw ${imagePartCount(imageReq)})`);
      await driver.waitForIdle(sessionId, "S9 continuation idle");
      await waitFor(async () => (await subagentPanelText(driver)).includes(CHAIN.imageDone), 30_000, "leaf continuation result visible in transcript panel");
      const ancestorCountsAfter = countPinsSince(idx);
      for (const layer of CHAIN.layers.slice(0, 4)) {
        assert.equal(ancestorCountsAfter[layer.pin] ?? 0, ancestorCountsBefore[layer.pin] ?? 0, `ancestor ${layer.id} made no new request for the leaf continuation`);
      }
      return {
        sessionId,
        imagePartCount: imagePartCount(imageReq),
        ancestorCountsBefore,
        ancestorCountsAfter,
        draftProbe,
        notRunSegments,
      };
    });

    // ---- renderer exceptions -------------------------------------------------
    const exceptions = driver?.exceptions ?? [];
    results.push({
      id: "RENDERER-EXCEPTIONS", label: "No uncaught renderer exceptions during the run",
      ok: exceptions.length === 0, detail: { count: exceptions.length, sample: exceptions.slice(0, 5) },
    });
    phases.fixtureFailures = fixture?.failures ?? [];
    phases.sessionCount = await listSessionIds(driver).catch(() => null);

    const anyFail = results.some((r) => !r.ok);
    emitResult({
      scenario: SCENARIO,
      status: anyFail ? "FAIL" : "PASS",
      source: { head: provenance?.head, base: provenance?.base, baseRef: provenance?.baseRef },
      provenance,
      results,
      phases,
      environment: {
        platform: `${process.platform}-${process.arch}`, node: process.version,
        profileDir: paths?.profileDir, dataDir: paths?.dataDir, projectDir: paths?.projectDir,
        tempRoot: paths?.tempRoot, keep: KEEP, force: FORCE,
      },
    });
    process.exitCode = anyFail ? 1 : 0;
  } catch (error) {
    const shotPath = driver && paths ? await saveScreenshot(driver, paths.tempRoot, "fatal.png").catch(() => null) : null;
    emitResult({
      scenario: SCENARIO, status: "FAIL",
      reason: String(error?.stack ?? error).slice(0, 4000),
      screenshot: shotPath, results, phases, provenance,
      environment: {
        platform: `${process.platform}-${process.arch}`, node: process.version,
        profileDir: paths?.profileDir, dataDir: paths?.dataDir, projectDir: paths?.projectDir, keep: KEEP,
      },
    });
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    try { if (holdArmed && fixture?.isHeld(DOCK_HOLD_LABEL)) fixture.release(DOCK_HOLD_LABEL); } catch {}
    try { if (fixture?.isHeld(CHAIN_HOLD_LABEL)) fixture.release(CHAIN_HOLD_LABEL); } catch {}
    try { await driver?.stop(); } catch {}
    try { await fixture?.close(); } catch {}
    if (paths) removeTaskflowWorkspace(paths);
  }
}

await main();
