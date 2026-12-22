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
// picking agents/models in the composer and typing real prompts.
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
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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
  createOrganizationModelFixture,
  DOCK_HOLD_LABEL,
  checkOrganizationScript,
  delegationResults,
  hasTool,
  requestText,
  toolNames,
} from "./e2e/agent-organization-model.mjs";
import {
  closeSettings,
  copyAgentViaUi,
  createAgentViaUi,
  deleteAgentViaUi,
  discoverNewSession,
  dockObserve,
  listSessionIds,
  newSession,
  openSettingsAgents,
  pickAgentInComposer,
  pickModelInComposer,
  reopenAgentPrompt,
  saveScreenshot,
  setAgentEnabled,
  setOrganizationParent,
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

async function runScenario(results, id, label, fn) {
  try {
    const detail = await fn();
    results.push({ id, label, ok: true, detail: detail ?? null });
    return true;
  } catch (error) {
    const detail = {
      error: String(error?.stack ?? error).slice(0, 4000),
      ...(error instanceof ContractGap ? { surface: error.surface, contractGap: true } : {}),
    };
    results.push({ id, label, ok: false, detail });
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
        models: ALL_MODEL_IDS.map((id) => ({ id, availableForSubagents: true })),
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
    try { await driver?.stop(); } catch {}
    try { await fixture?.close(); } catch {}
    if (paths) removeTaskflowWorkspace(paths);
  }
}

await main();
