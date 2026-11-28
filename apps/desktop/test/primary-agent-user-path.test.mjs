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
  // Launch re-reads the catalog every time: no cached prompt can go stale.
  assert.match(
    launch,
    /const primaryAgent = await resolvePrimaryAgentLaunch\(sessionId, agentId, projectPath\);/,
  );
  const resolveStart = launch.indexOf("async function resolvePrimaryAgentLaunch(");
  assert.ok(resolveStart >= 0);
  const resolveBody = launch.slice(resolveStart, launch.indexOf("async function", resolveStart + 1));
  assert.match(resolveBody, /host!\.call<[\s\S]*?>\(\s*"primaryAgents\.catalog"/);
  assert.match(resolveBody, /return \{ agentId: selected\.id, primaryAgentPrompt: selected\.prompt \};/);
  assert.doesNotMatch(resolveBody, /cache/i);
  // Only the prompt crosses the seam; model, permission, tools, and MCP do not vary by Agent.
  assert.match(
    launch,
    /\.\.\.\(primaryAgent\.primaryAgentPrompt\s*\?\s*\{ primaryAgentPrompt: primaryAgent\.primaryAgentPrompt \}\s*:\s*\{\}\),/,
  );
  const launchBody = launch.slice(launch.indexOf("const primaryAgent = await resolvePrimaryAgentLaunch"));
  assert.doesNotMatch(launchBody, /permissionMode.*primaryAgent|primaryAgent.*permissionMode/);
});
