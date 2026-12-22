import { readMainModule } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sessionLaunchSource = await readMainModule("runtime/session-launch.ts");
const providerCatalogSource = await readMainModule("runtime/provider-catalog.ts");
const desktopSidecarSource = await readMainModule("runtime/sidecar.ts");
const eventPersistenceSource = await readMainModule("runtime/event-persistence.ts");
const hostRuntimeSource = await readMainModule("runtime/host.ts");
const sidecarSource = await readFile(
  new URL("../../../packages/agent-runtime/src/sidecar.ts", import.meta.url),
  "utf8",
);
const hostSessionsSource = await readFile(
  new URL("../../../crates/host-core/src/sessions.rs", import.meta.url),
  "utf8",
);
const pageSource = await readFile(
  new URL("../src/components/settings/AgentAgentsPage.tsx", import.meta.url),
  "utf8",
);
const hostCollectionSource = await readFile(
  new URL("../src/hooks/use-host-collection.ts", import.meta.url),
  "utf8",
);
const hostProcessSource = await readFile(
  new URL("../../../packages/host-runtime/src/host-process.ts", import.meta.url),
  "utf8",
);

test("every launch resolves the subagent catalog and its pinned models", () => {
  // The unified catalog is fetched fresh per launch from the host registry,
  // so an edit in the UI takes effect on the next prompt with no restart, and
  // delegate pins are resolved from that same snapshot here because the
  // credentials and the models.dev catalog live on this side.
  assert.match(sessionLaunchSource, /async function agentCatalogForProject\(/);
  assert.match(sessionLaunchSource, /fetchAgentCatalog\(runtimeState\.host!, projectPath\)/);
  // A remote workspace has no local instruction root and resolves its Agent
  // catalog at the global level: project files that merely share the remote
  // path must never be scanned on this machine.
  assert.match(
    sessionLaunchSource,
    /const localInstructionRoot = remoteWorkspace \? undefined : projectPath/,
  );
  assert.match(
    sessionLaunchSource,
    /const catalogScopeProjectPath = remoteWorkspace\s*\n\s*\? undefined/,
  );
  // No local Markdown scan remains on the launch path: the catalog projection
  // is the only definition source.
  assert.doesNotMatch(sessionLaunchSource, /loadAgentCatalog/);
  assert.match(sessionLaunchSource, /await resolveAgentProviders\(\{/);
  assert.match(
    sessionLaunchSource,
    /definitions: availableAgents\(rootAgentLaunch\.agentCatalog\),/,
  );
  // The canonical definition and catalog cross to the runtime alongside the
  // resolved delegate bindings.
  assert.match(sessionLaunchSource, /agentDefinition: primaryAgent\.agentDefinition,/);
  assert.match(sessionLaunchSource, /agentCatalog: primaryAgent\.agentCatalog,/);
  assert.match(sessionLaunchSource, /subagentProviders: subagentBindings\.providers,/);
  // Discovery problems must not fail the turn, only be reported.
  assert.match(sessionLaunchSource, /"agent definitions have problems"/);
});

test("subagent models use the exact stored binding for thinking capability", () => {
  assert.match(providerCatalogSource, /const effectiveSubagentModelConfig = \(/);
  assert.match(
    providerCatalogSource,
    /const effectiveSubagentModelConfig = \([\s\S]*?modelsDevCatalog\.configureAccount\(provider\)[\s\S]*?modelsDevCatalog\.modelConfigFor\(/,
  );
  // The helper is used for definition pins, the pre-resolved delegation
  // catalog, and the on-demand Task.model path.
  const modelSource = [providerCatalogSource, sessionLaunchSource, desktopSidecarSource].join("\n");
  assert.equal(modelSource.match(/effectiveSubagentModelConfig\(/g)?.length, 3);
  assert.match(
    sessionLaunchSource,
    /const configuredProvider = providers\.providers\.find\([\s\S]*?effectiveSubagentModelConfig\(/,
  );
});

test("the sidecar forwards the canonical definition/catalog and subagent bindings to the runtime", () => {
  assert.match(sidecarSource, /agentDefinition\?: AgentDefinition;/);
  assert.match(sidecarSource, /agentCatalog\?: AgentCatalog;/);
  assert.match(
    sidecarSource,
    /subagentProviders\?: Record<string, RuntimeProviderConfig>;/,
  );
  assert.match(sidecarSource, /subagentModelKeys\?: string\[\];/);
  // The retired definition-list echo stays retired: identity and delegation
  // come from `agentDefinition` + `agentCatalog`, never a parallel list.
  assert.match(sidecarSource, /subagents\?: never;/);
  assert.match(sessionLaunchSource, /subagentModelKeys,/);
  // Once for the reuse check, once for the constructor: a changed catalog must
  // rebuild the runtime rather than silently keep the old delegates.
  assert.equal(sidecarSource.match(/^\s+agentDefinition,$/gm)?.length, 2);
  assert.equal(sidecarSource.match(/^\s+agentCatalog,$/gm)?.length, 2);
  assert.equal(sidecarSource.match(/^\s+subagentProviders,$/gm)?.length, 2);
  assert.equal(sidecarSource.match(/^\s+subagentModelKeys,$/gm)?.length, 2);
});

test("on-demand Task.model lookup uses unique provider matching (#286)", () => {
  assert.match(desktopSidecarSource, /findSubagentProviderSource\(/);
  assert.match(desktopSidecarSource, /subagentProviderLookupError\(/);
  assert.doesNotMatch(
    desktopSidecarSource,
    /filter\(\(p\) => \(p\.vendorKey[\s\S]*?\[0\]/,
  );
});

test("persisted subagent rows keep their attribution", () => {
  assert.match(
    eventPersistenceSource,
    /function subagentTagged\(message: UiMessage, envelope: AgentEventEnvelope\)/,
  );
  assert.match(eventPersistenceSource, /message: subagentTagged\(event\.message, envelope\),/);
  assert.match(eventPersistenceSource, /tagMessageToolLineage\(message, envelope\)/);
  assert.match(eventPersistenceSource, /toolCallLineage\(started \?\? \{\}, envelope\)/);
  // host-core round-trips both through the message `meta` object.
  assert.match(hostSessionsSource, /pub parent_tool_call_id: Option<String>/);
  assert.match(hostSessionsSource, /meta_obj\.insert\("parentToolCallId"\.into\(\)/);
  assert.match(hostSessionsSource, /\.get\("agentName"\)/);
});

test("a permission request names the delegate that asked", () => {
  assert.match(hostRuntimeSource, /const asking = activeToolCalls\.get\(/);
  assert.match(hostRuntimeSource, /asking\?\.agentName \? \{ agentName: asking\.agentName \}/);
  assert.match(hostRuntimeSource, /asking\?\.parentToolCallId/);
});

test("a dead host transport degrades quietly instead of warning", () => {
  // Shutdown and supervised restarts reject every call. These three reads only
  // add optional context, so they check the transport first — otherwise every
  // quit files routine teardown under the same warn line as a registry that
  // genuinely cannot be read.
  for (const fn of ["refreshUserMcp", "activeUserSkills"]) {
    const start = sessionLaunchSource.indexOf(`async function ${fn}(`);
    assert.notEqual(start, -1, fn);
    const body = sessionLaunchSource.slice(start, start + 1800);
    assert.match(body, /if \(!runtimeState\.host\?\.isAvailable\(\)\) return \[\];/, fn);
    // The guard only stops calls that have not started; one already in flight at
    // dispose is rejected too, so the catch has to classify it as well.
    assert.match(body, /if \(!isHostUnavailable\(error\)\) \{/, fn);
  }
  // The catalog read is the third quiet degradation: a dead transport
  // resolves to `undefined` (the explicit builtin fallback), not a warning.
  const catalogStart = sessionLaunchSource.indexOf("async function agentCatalogForProject(");
  assert.notEqual(catalogStart, -1, "agentCatalogForProject");
  const catalogBody = sessionLaunchSource.slice(catalogStart, catalogStart + 1800);
  assert.match(catalogBody, /if \(!runtimeState\.host\?\.isAvailable\(\)\) return undefined;/);
  assert.match(catalogBody, /if \(!isHostUnavailable\(error\)\) \{/);
  // The bare guard only covers a host that was never constructed.
  assert.doesNotMatch(sessionLaunchSource, /^\s+if \(!host\) return \[\];$/m);
  assert.match(
    sessionLaunchSource,
    /const isHostUnavailable = \(error: unknown\): boolean =>[\s\S]*?ErrorCodes\.HOST_UNAVAILABLE/,
  );
  // Classification works only because both teardown rejections are tagged.
  assert.match(
    hostProcessSource,
    /if \(this\.closed\) throw this\.unavailableError\("host-core is unavailable"\);/,
  );
  assert.match(
    hostProcessSource,
    /this\.closeTransport\(this\.unavailableError\("host-core disposed"\)\);/,
  );
  assert.match(hostProcessSource, /errorCode: ErrorCodes\.HOST_UNAVAILABLE,/);
});

test("the subagents page recovers when the host comes back", () => {
  // The page loads through the shared host-collection hook, which owns the
  // plugin-changed and host-status subscriptions.
  assert.match(pageSource, /useHostCollection\(fetchCatalog, EMPTY_CATALOG/);
  assert.match(hostCollectionSource, /api\.onHostStatus\(\(status\) => \{\n\s+if \(status\.ok\) void reload\(\);/);
  // Both subscriptions have to be released, so the effect returns a composed
  // cleanup rather than a single unsubscribe.
  assert.match(hostCollectionSource, /offPluginChanged\(\);\n\s+offHostStatus\(\);/);
});

test("a switched-off builtin leaves the delegation catalog, not the page", () => {
  // Availability is applied when the delegation list is projected from the
  // unified catalog (`availableAgents` keeps only enabled rows), so the
  // switch takes effect on the next prompt and the catalog keeps the row
  // for Settings. There is no separate builtin-disable read on this path.
  assert.match(
    sessionLaunchSource,
    /definitions: availableAgents\(rootAgentLaunch\.agentCatalog\),/,
  );
  assert.doesNotMatch(sessionLaunchSource, /"agents\.disabledBuiltins"/);
  assert.doesNotMatch(sessionLaunchSource, /disabledBuiltinSubagents/);
  // The unified page has no builtin-only switch: builtin rows are read-only
  // and enable state flows through the one scoped setAgentEnabled path.
  assert.doesNotMatch(pageSource, /setBuiltinSubagentEnabled/);

});
