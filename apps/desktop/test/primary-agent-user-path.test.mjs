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
const draft = await read("../src/components/settings/primary-agent-draft.ts");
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
  // The hover card resolves the stored id through the one shared display rule,
  // so a user Agent shows its own name and the builtin row its localized one.
  assert.match(hoverCard, /const agentLabel = primaryAgentDisplayLabel\(session\.agentId, sessionAgents, t\);/);
  // It reads that session's own catalog scope instead of assuming the active
  // project, and a reply for a previous session never renames this one.
  assert.match(hoverCard, /primaryAgentCatalogScope\(session\.projectPath\)/);
  assert.match(hoverCard, /let current = true;/);
  assert.match(hoverCard, /if \(current\) setSessionAgents\(catalog\.agents\);/);
  assert.match(hoverCard, /current = false;/);
  // Rendering is read-only: a resolved or missing identity never rewrites the
  // saved preference.
  assert.doesNotMatch(hoverCard, /rememberPrimaryAgent|saveSidebarPreferences/);
  assert.match(
    hoverCard,
    /sidebar-session-hover-card-tag-accent">\{agentLabel\}/,
  );
});

test("editing an Agent prompt changes what the next launch runs", async () => {
  // The editor writes the desired id through the shared write input, while the
  // first argument addresses the document as it was loaded. An untouched name
  // is omitted; a manually cleared one is sent as an explicit empty string.
  assert.match(settingsPage, /const fields = primaryAgentWriteInput\(draft\);/);
  assert.match(settingsPage, /const payload = \{ \.\.\.fields, scope, projectPath \};/);
  assert.match(settingsPage, /await api\.updatePrimaryAgent\(editing\.id, payload\)/);
  assert.match(draft, /id: draft\.id\.trim\(\),/);
  assert.match(draft, /const name = draft\.nameTouched \? draft\.name\.trim\(\) : undefined;/);
  assert.match(draft, /\.\.\.\(name !== undefined \? \{ name \} : \{\}\),/);
  assert.match(draft, /prompt: draft\.prompt,/);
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
