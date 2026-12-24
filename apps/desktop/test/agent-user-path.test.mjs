/**
 * Unified agent user path (source contract).
 *
 * The settings page is the one place an agent is created, edited, enabled,
 * moved and organized; the composer picker starts a session from any enabled
 * agent. These assertions pin the wiring the product E2E drives through real
 * inputs: catalog reads, whole-map organization saves, stable testids, and
 * the absence of the removed primary/subagent split.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readComposerModule } from "./helpers/composer-source.mjs";
import { readStoreModule } from "./helpers/source-contracts.mjs";

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

const page = await read("../src/components/settings/AgentAgentsPage.tsx");
const orgTree = await read("../src/components/settings/AgentOrganizationTree.tsx");
const editor = await read("../src/components/settings/AgentEditorSheet.tsx");
const picker = await readComposerModule("ComposerAgentPicker.tsx");
const sessionSlice = await readStoreModule("slices/session-slice.ts");
const hoverCard = await read("../src/features/sessions/SessionHoverCard.tsx");

test("the single Agents page reads one catalog and writes through the unified API", () => {
  assert.match(page, /api\.agentCatalog\(/);
  assert.match(page, /api\.createAgent\(/);
  assert.match(page, /api\.updateAgent\(editing\.id, payload\)/);
  assert.match(page, /api\.removeAgent\(agent\.id,/);
  assert.match(page, /api\.setAgentEnabled\(/);
  assert.doesNotMatch(page, /modeSwitch=/);
  assert.doesNotMatch(
    page,
    /capabilityRestoreInheritance|capabilityInheritedFromGlobal|capabilityOverriddenForProject/,
  );
  assert.match(page, /api\.transferAgent\(/);
  assert.match(page, /api\.onAgentDefinitionChanged\(/);
  // No primary/subagent tabs or legacy page components remain.
  assert.doesNotMatch(page, /role="tablist"|agents-view-primary|agents-view-subagent/);
  assert.doesNotMatch(page, /AgentPrimaryAgentsPage|AgentSubagentsPage/);
  assert.doesNotMatch(page, /createUserSubagent|updatePrimaryAgent|primaryAgentCatalog/);
});

test("organization edits save the whole parent map atomically and block cycles", () => {
  assert.match(page, /organizationIssues\(effectiveParents\)/);
  assert.match(page, /api\.agentOrganizationSet\(\{ parents: \{ \.\.\.effectiveParents \} \}\)/);
  assert.doesNotMatch(page, /agentOrganizationSet\(\{[^}]*childId/);
  assert.match(page, /<AgentOrganizationTree/);
  // Dangling parents render grey phantom rows instead of errors.
  assert.match(orgTree, /agent-org-phantom-\$\{childId\}/);
  assert.match(page, /hasDanglingParent\(organization, byId, agent\.id\)/);
  assert.match(page, /data-testid="agent-organization-section"/);
  assert.match(page, /data-testid="agent-org-save"/);
  assert.match(page, /data-testid="agent-org-issues"/);
});

test("rows and the editor expose stable testids for real-input product E2E", () => {
  assert.match(page, /testId=\{`agent-row-\$\{agent\.id\}`\}/);
  assert.match(page, /data-testid=\{`agent-edit-\$\{agent\.id\}`\}/);
  assert.match(page, /data-testid=\{`agent-row-tools-\$\{agent\.id\}`\}/);
  assert.match(page, /data-testid="agent-add-button"/);
  assert.match(orgTree, /data-testid=\{`agent-org-node-\$\{agent\.id\}`\}/);
  assert.doesNotMatch(orgTree, /SettingsMenuSelect/);
  for (const testid of [
    "agent-editor-sheet",
    "agent-name-input",
    "agent-id-input",
    "agent-description-input",
    "agent-prompt-input",
    "agent-tools-field",
    "agent-model-pin-field",
    "agent-fallback-models-field",
    "agent-max-tokens-input",
    "agent-editor-save",
  ]) {
    assert.match(editor, new RegExp(`data-testid="${testid}"`), `${testid} must exist`);
  }
  // Tool selection is a real radio choice among all / specific / none.
  assert.match(editor, /agent\.toolsAll/);
  assert.match(editor, /agent\.toolsExplicit/);
  assert.match(editor, /agent\.toolsNone/);
});

test("choosing an agent in the Composer starts from it, non-root included", () => {
  assert.match(picker, /\.agentCatalog\(agentCatalogScope\(projectPath\)\)/);
  assert.match(picker, /agentSelectableAgents\(agentId, agents \?\? undefined\)/);
  assert.match(picker, /data-testid="composer-agent-picker"/);
  assert.match(picker, /data-testid=\{`composer-agent-option-\$\{agent\.id\}`\}/);
  assert.match(picker, /role="menuitemradio"/);
  assert.match(picker, /await configureActiveSession\(\{\s*agentId: next\.id,/);
  // The directly-operated agent's stored model preference applies on switch;
  // the picker never decides permission or any other session mode.
  assert.match(picker, /agentSwitchModelConfig\(next,/);
  assert.doesNotMatch(picker, /permissionMode/);
  assert.match(picker, /rememberAgent\(next, projectPath\)/);
});

test("the session configure path persists the chosen agent id", () => {
  assert.match(sessionSlice, /agentId: config\.agentId \?\?/);
  assert.match(sessionSlice, /applyOptimisticSessionConfiguration\(session, config\)/);
});

test("the hover card resolves the stored id through the unified catalog", () => {
  assert.match(hoverCard, /agentDisplayLabel\(session\.agentId, sessionAgents, t\)/);
  assert.match(hoverCard, /agentCatalogScope\(session\.projectPath\)/);
  assert.match(hoverCard, /\.agentCatalog\(agentCatalogScope\(session\.projectPath\)\)/);
  assert.doesNotMatch(hoverCard, /rememberAgent|saveSidebarPreferences/);
});
