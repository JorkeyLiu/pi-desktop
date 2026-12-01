import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readComposerModule } from "./helpers/composer-source.mjs";
import { readStoreModule } from "./helpers/source-contracts.mjs";

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

const picker = await readComposerModule("ComposerAgentPicker.tsx");
const sessionSlice = await readStoreModule("slices/session-slice.ts");
const hoverCard = await read("../src/features/sessions/SessionHoverCard.tsx");
const settingsPage = await read("../src/components/settings/AgentPrimaryAgentsPage.tsx");
const launch = await read("../electron/main/runtime/session-launch.ts");
const resolver = await read("../electron/main/runtime/primary-agent-launch.ts");

test("choosing a custom Agent surfaces it as the session's visible Agent", async () => {
  // Choosing writes only the Agent id through the existing configure path.
  assert.match(
    picker,
    /await configureActiveSession\(\{\s*agentId: next\.id,/,
  );
  // The configure path persists the id onto the draft or the live session.
  assert.match(sessionSlice, /agentId: config\.agentId \?\?/);
  assert.match(sessionSlice, /applyOptimisticSessionConfiguration\(session, config\)/);
  // The visible surface resolves the stored id to a label: builtin name or id.
  assert.match(hoverCard, /const agentId = normalizeAgentId\(session\.agentId\);/);
  assert.match(
    hoverCard,
    /const agentLabel = agentId === BUILTIN_PRIMARY_AGENT_ID\s*\?\s*t\("primaryAgent\.builtinName"\)\s*:\s*agentId;/,
  );
  assert.match(
    hoverCard,
    /sidebar-session-hover-card-tag-accent">\{agentLabel\}/,
  );
});

test("editing an Agent prompt changes what the next launch runs", async () => {
  // The editor saves the prompt text through the update channel.
  assert.match(settingsPage, /await api\.updatePrimaryAgent\(editing\.id, \{/);
  assert.match(settingsPage, /prompt: draft\.prompt,/);
  // Launch re-reads the catalog on every launch: the resolver owns the read,
  // and the launch path hands it the selected id and project each time — a
  // remote workspace resolves globally instead of scanning a local directory.
  assert.match(
    launch,
    /const primaryAgent = await primaryAgentLaunch\(\s*sessionId,\s*agentId,\s*remoteWorkspace \? undefined : projectPath,\s*\);/,
  );
  assert.match(resolver, /resolveAgainstCatalog\(agentId, \(\) => loadCatalog\(projectPath\)/);
  // The persona contract comes from the shared resolver, which honors the
  // catalog for every id (a user definition may shadow the builtin one).
  assert.match(resolver, /resolvePrimaryAgentFromCatalog\(catalog, requestedId \?\? ""\)/);
  assert.doesNotMatch(resolver, /cache/i);
  // Only the prompt crosses the seam; the persona is always explicit, never
  // an omission the runtime has to reinterpret.
  assert.match(launch, /primaryAgentPrompt: primaryAgent\.primaryAgentPrompt,/);
  assert.doesNotMatch(launch, /customSystemPrompt/);
  const launchBody = launch.slice(launch.indexOf("const primaryAgent = await primaryAgentLaunch"));
  assert.doesNotMatch(launchBody, /permissionMode.*primaryAgent|primaryAgent.*permissionMode/);
});
