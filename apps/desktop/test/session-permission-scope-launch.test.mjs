import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { capabilitiesFromModelConfig, modelConfigWithBinding } from "@pi-desktop/agent-runtime";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionLaunchRuntime } = await import("../electron/main/runtime/session-launch.ts");

/*
 * Authoritative session permission ceiling at launch: production launch
 * resolution seeds `sidecarParams.sessionPermissionScope` from the PERSISTED
 * session mode main read from the host — never from a renderer field.
 * `inherit` resolves against the global default exactly as primary
 * permission semantics resolve it, and the seed is always concrete
 * (fail-closed `ask`) so a reused runtime refreshes its ceiling from the
 * params on every launch. The runtime side is what clamps a `-auto` child
 * definition under an `ask` session; main's contract is that the current
 * ceiling actually arrives, on first launch and after tightening alike.
 */

function harness(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-permission-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = {
    id: "fixture-provider", vendorKey: "fixture", name: "Fixture", enabled: true,
    authKind: "none", baseUrl: "http://127.0.0.1:1/v1", apiStyle: "openai-chat",
    models: [{ id: "parent", thinkingLevels: ["off"] }],
  };
  const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
  const runtime = createSessionLaunchRuntime({
    runtimeState: { host: {
      isAvailable: () => true,
      call: async (method) => {
        if (method === "commandShells.list") return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return {};
        if (method === "agents.active") return { subagents: [] };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "project.memory.get") return {};
        throw new Error(`Unexpected host call ${method}`);
      },
    } },
    logger: { app() {} }, userMcp: { setRecords() {}, toolsForProject: async () => [] },
    plugins: { listLoaded: () => [], getSkills: () => [], getTools: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(), dataDir: root, vendorOAuth: {},
    modelsDevCatalog: { configureAccount: () => {}, ensureLoaded: async () => {}, findModel: () => undefined },
    getWorkspacePath: () => root, pluginActiveInProject: () => true,
    bindingForModel: (row, id) => row.models.find((m) => m.id === id),
    effectiveSubagentModelConfig: (row, id, catalog) => {
      const modelConfig = modelConfigWithBinding(catalog, row.models.find((m) => m.id === id));
      return { modelConfig, capabilities: capabilitiesFromModelConfig(modelConfig) };
    },
    normalizeThinkingLevel: () => "off",
  });
  const launch = (session, settings = {}) =>
    runtime.resolveAgentRuntimeLaunch("session", {
      providerId: provider.id, modelId: "parent", projectPath: root, ...session,
    }, settings);
  return { launch, root };
}

test("an ask session seeds sessionPermissionScope=ask even when the global default is auto", async (t) => {
  const { launch } = harness(t);
  const params = (await launch({ permissionMode: "ask" }, { defaultPermissionMode: "auto" })).sidecarParams;
  assert.equal(params.sessionPermissionScope, "ask");
  // The preferred field only: the legacy per-turn `permissionMode` record
  // must not ride along and shadow the session ceiling at the sidecar.
  assert.equal(params.permissionMode, undefined);
});

test("an explicit session mode wins over the global default in both directions", async (t) => {
  const { launch } = harness(t);
  assert.equal(
    (await launch({ permissionMode: "auto" }, { defaultPermissionMode: "ask" })).sidecarParams.sessionPermissionScope,
    "auto",
  );
  assert.equal(
    (await launch({ permissionMode: "accept-edits" }, { defaultPermissionMode: "auto" })).sidecarParams.sessionPermissionScope,
    "accept-edits",
  );
});

test("inherit resolves against the global default; no source names a mode -> fail-closed ask", async (t) => {
  const { launch } = harness(t);
  assert.equal(
    (await launch({ permissionMode: "inherit" }, { defaultPermissionMode: "accept-edits" })).sidecarParams.sessionPermissionScope,
    "accept-edits",
  );
  assert.equal(
    (await launch({ permissionMode: "inherit" }, { defaultPermissionMode: "auto" })).sidecarParams.sessionPermissionScope,
    "auto",
  );
  assert.equal(
    (await launch({ permissionMode: "inherit" }, { defaultPermissionMode: "ask" })).sidecarParams.sessionPermissionScope,
    "ask",
  );
  assert.equal(
    (await launch({ permissionMode: "inherit" }, {})).sidecarParams.sessionPermissionScope,
    "ask",
  );
  assert.equal(
    (await launch({}, {})).sidecarParams.sessionPermissionScope,
    "ask",
  );
  assert.equal(
    (await launch({}, { defaultPermissionMode: "accept-edits" })).sidecarParams.sessionPermissionScope,
    "accept-edits",
  );
  assert.equal(
    (await launch({ permissionMode: "inherit" }, { defaultPermissionMode: "everything" })).sidecarParams.sessionPermissionScope,
    "ask",
  );
});
test("tightening re-reads the CURRENT persisted ceiling on the next launch (reuse refresh)", async (t) => {
  const { launch } = harness(t);
  const session = { permissionMode: "auto" };
  assert.equal((await launch(session, {})).sidecarParams.sessionPermissionScope, "auto");
  // The user tightens the session after the first launch. The next launch
  // (next prompt, reconnect after a renderer reload, or an independent
  // resume) resolves fresh host state, so the params a reused runtime
  // refreshes from carry the tightened ceiling — never the stale seed.
  session.permissionMode = "ask";
  assert.equal((await launch(session, {})).sidecarParams.sessionPermissionScope, "ask");
  // Anything the persisted session does not name as a concrete mode is
  // not trusted as a widen field either: resolution falls back to the
  // global default (and to fail-closed `ask` when that is absent too).
  assert.equal(
    (await launch({ permissionMode: "everything" }, { defaultPermissionMode: "auto" })).sidecarParams.sessionPermissionScope,
    "auto",
  );
});
