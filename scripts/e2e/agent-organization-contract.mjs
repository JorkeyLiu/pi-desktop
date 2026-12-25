// Contract constants for scripts/e2e-agent-organization-product.mjs.
//
// This module is the single seam between the product E2E and the unified
// agent-settings renderer surface (ADR 0354). The renderer owner is adding
// stable accessible labels/testids for that surface; when those land, update
// the candidate lists here only. Resolution order is always:
//   1. data-testid
//   2. accessible name (aria-label / associated <label> / visible text)
//   3. the class hooks the current production UI already ships
// Nothing here hard-codes a copy string that production can rename without
// notice: every candidate is a list, and a missing surface raises a
// ContractGap with a DOM diagnostic instead of passing silently.

/** Fixture provider model ids (loopback SSE fixture is the only model). */
export const MODEL_IDS = {
  default: "org-model-default",
  mainPin: "org-model-main",
  nexusPin: "org-model-nexus",
  inspectorPin: "org-model-inspector",
  override: "org-model-override",
};
export const ALL_MODEL_IDS = Object.values(MODEL_IDS);

/** The fixture file the Inspector must actually read through its Read tool. */
export const FIXTURE_FILE = "fixture-note.md";
export const FIXTURE_CONTENT_MARKER = "ORG-FIXTURE-FILE-CONTENT-7f3a";

/**
 * Agents created through the real settings UI. Ids are the machine identity;
 * display names are deliberately distinct from the builtins so a picker row
 * can never be mistaken for `default`/`general`.
 *
 * - org-main: root, tools [] (pure coordination; delegation comes from the
 *   organization, never from the definition).
 * - org-nexus: tools [], intermediate coordinator.
 * - org-inspector: explicit ordinary read tools, leaf under org-nexus.
 * - org-writer: tools [], no subordinates, completable with zero tools.
 */
export const AGENTS = {
  main: {
    id: "org-main",
    name: "Organization Main",
    description: "Root coordinator for the organization product E2E.",
    prompt:
      "You are Organization Main (ORG-MAIN-PERSONA). Coordinate only: delegate, then synthesize the delegates' reports.",
    tools: [],
    modelId: MODEL_IDS.mainPin,
  },
  nexus: {
    id: "org-nexus",
    name: "Organization Nexus",
    description: "Intermediate coordinator for the organization product E2E.",
    prompt:
      "You are Organization Nexus (ORG-NEXUS-PERSONA). Coordinate your delegates and pass their evidence upward.",
    tools: [],
    modelId: MODEL_IDS.nexusPin,
  },
  inspector: {
    id: "org-inspector",
    name: "Organization Inspector",
    description: "Read-only inspector for the organization product E2E.",
    prompt:
      "You are Organization Inspector (ORG-INSPECTOR-PERSONA). Read the files your brief names and report what they contain.",
    tools: ["Read", "Glob", "Grep"],
    modelId: MODEL_IDS.inspectorPin,
  },
  writer: {
    id: "org-writer",
    name: "Organization Writer",
    description: "Zero-tool writer for the organization product E2E.",
    prompt:
      "You are Organization Writer (ORG-WRITER-PERSONA). Answer from your brief alone; you have no tools.",
    tools: [],
    modelId: null,
  },
  ghost: {
    id: "org-ghost",
    name: "Organization Ghost",
    description: "Temporary parent used only to create a dangling organization reference.",
    prompt: "You are Organization Ghost (ORG-GHOST-PERSONA). Temporary fixture agent.",
    tools: [],
    modelId: null,
  },
};

/** parents: child id -> parent id (roots are absent keys). */
export const ORGANIZATION_PARENTS = {
  [AGENTS.nexus.id]: AGENTS.main.id,
  [AGENTS.inspector.id]: AGENTS.nexus.id,
};

/** Markers that make each scripted turn attributable on the provider wire. */
export const MARKERS = {
  rootOnly: "ORG-S1-ROOT-ONLY-TOKEN",
  s1Root: "ORG-S1-ROOT",
  s1NexusBrief: "ORG-S1-NEXUS-BRIEF: read fixture-note.md via the inspector",
  s1InspectorReport: "ORG-S1-INSPECTOR-REPORT",
  s1NexusSynth: "ORG-S1-NEXUS-SYNTH",
  s1DirectBrief: "ORG-S1-DIRECT-BRIEF: read fixture-note.md yourself",
  s1MainFinal: "ORG-S1-MAIN-FINAL",
  s2Inspector: "ORG-S2-DIRECT-INSPECTOR",
  s2Report: "ORG-S2-INSPECTOR-REPORT",
  s3Writer: "ORG-S3-DIRECT-WRITER",
  s3Done: "ORG-S3-WRITER-DONE",
  s4Disabled: "ORG-S4-DISABLED-NEXUS",
  s4DisabledFinal: "ORG-S4-DISABLED-FINAL",
  s4Enabled: "ORG-S4-NEXUS-ENABLED",
  s4EnabledFinal: "ORG-S4-ENABLED-FINAL",
  s5Dangling: "ORG-S5-DANGLING-PARENT",
  s5DanglingFinal: "ORG-S5-DANGLING-FINAL",
  s5Direct: "ORG-S5-DIRECT-INSPECTOR",
  s5DirectReport: "ORG-S5-INSPECTOR-REPORT",
  s6Model: "ORG-S6-MODEL-OVERRIDE",
  s6Brief: "ORG-S6-BRIEF: report briefly",
  s6InspectorReport: "ORG-S6-INSPECTOR-REPORT",
  s6MainFinal: "ORG-S6-MAIN-FINAL",
};

/**
 * Markers proving a built tree actually contains the unified agents
 * production surface. The current build predates that surface (only the
 * shared foundation has landed), so the product runner records NOT RUN
 * instead of failing against the legacy primary/subagent UI. Production
 * owners land their pieces behind these markers; one of them appearing in
 * the built main/renderer bundle is the readiness signal.
 */
export const PRODUCTION_READINESS_MARKERS = [
  "pi-desktop/agent/organization/get",
  "pi-desktop/agent/organization/set",
  "agents.organization.get",
  "agents.organization.set",
  "organizationGet",
  "agent-organization-section",
  "agent-org-save",
  "agent-editor-sheet",
  "agent-organization",
  "AgentOrganization",
];

/**
 * UI candidate selectors. Each entry is tried in order; `{testid}` matches
 * `[data-testid="..."]`, `{aria}` matches aria-label equality or prefix,
 * `{label}` matches an associated <label> text or a field container whose
 * text starts with the label, `{text}` matches visible text (exact item
 * text for menu rows), `{css}` is the production class hook.
 */
export const UI = {
  // Settings page toggles settings<->chat in the sidebar (no dedicated
  // back-to-app control). Opening and closing both use this button.
  navSettings: [{ css: '[data-nav="settings"]' }],
  navAgents: [
    { testid: "settings-nav-agents" },
    { css: '.settings-nav [data-settings-tab="agents"]' },
    { aria: "Agent" },
    { text: "Agent" },
  ],
  // Closing uses the secondary window's own close button: the sidebar
  // settings toggle stays mounted underneath the window scrim, so a click
  // aimed at it lands on the scrim instead of the button.
  navBackToApp: [{ css: '[data-nav="close-secondary"]' }, { css: '[data-nav="settings"]' }],
  settingsShell: [{ css: ".settings-shell, .settings-nav" }],
  // agent-add-button is a <span> inside the real <button>; helpers click the
  // closest button ancestor when the resolved node is not itself a button.
  newAgent: [
    { testid: "agent-add-button" },
    { text: "New agent" },
  ],
  editorSheet: [
    { testid: "agent-editor-sheet" },
    { css: ".ext-sheet[role='dialog']" },
  ],
  fieldName: [
    { testid: "agent-name-input" },
    { label: "Name" },
  ],
  fieldId: [
    { testid: "agent-id-input" },
    { label: "ID" },
  ],
  fieldDescription: [
    { testid: "agent-description-input" },
    { label: "Description" },
  ],
  fieldPrompt: [
    { testid: "agent-prompt-input" },
    { label: "Body" },
    { label: "Persona prompt" },
    { label: "Instructions" },
  ],
  toolsGroup: [
    { testid: "agent-tools-field" },
    { ariaContains: "tools" },
    { label: "Ordinary tools" },
    { label: "Tools" },
  ],
  // Organization is edited in its own section on the Agents page, not in
  // the editor sheet. Production renders a drag-only file tree
  // (AgentOrganizationTree): each row is agent-org-node-<id>, dropping a
  // row on another nests it, and the row detach button returns it to
  // top level. There is no per-row parent dropdown any more.
  organizationSection: [
    { testid: "agent-organization-section" },
    { css: '[data-testid="agent-organization-section"]' },
  ],
  orgNode: (id) => [{ testid: `agent-org-node-${id}` }],
  orgSave: [{ testid: "agent-org-save" }],
  orgCancel: [{ testid: "agent-org-cancel" }],
  modelField: [
    { testid: "agent-model-pin-field" },
    { aria: "Model" },
    { label: "Model" },
  ],
  scopeGlobal: [{ text: "Global" }],
  saveButton: [
    { testid: "agent-editor-save" },
    { text: "Save" },
  ],
  cancelButton: [
    { testid: "agent-editor-cancel" },
    { text: "Cancel" },
  ],
  agentChip: [
    { testid: "composer-agent-picker" },
    { css: ".composer-agent-chip" },
    { ariaPrefix: "Select agent" },
  ],
  agentOption: (id) => [{ testid: `composer-agent-option-${id}` }],
  // The composer model chip has no testid in production; the class hook and
  // its accessible name are the stable seam.
  modelChip: [
    { testid: "composer-model-chip" },
    { css: ".composer-model-thinking-chip" },
    { ariaPrefix: "Model:" },
  ],
  newTask: [{ css: '[data-nav="new-task"]' }],
  composer: [{ css: '.composer-input[contenteditable="true"]' }],
  dock: [
    { testid: "subagent-dock" },
    { css: ".subagent-dock" },
  ],
  dockHeaderToggle: [
    { testid: "subagent-dock-toggle" },
    { css: ".subagent-dock-toggle" },
  ],
  dockRow: [
    { testid: "subagent-dock-row" },
    { css: ".subagent-dock-row" },
  ],
  subagentTab: [
    { testid: "subagent-transcript-tab" },
    { css: ".subagent-transcript-tab" },
  ],
  deleteMenuItem: [
    { text: "Delete" },
    { text: "Remove" },
  ],
  confirmDelete: [{ text: "Click again to delete" }],
};

/**
 * A surface the current renderer does not expose yet (no candidate matched
 * within the condition timeout). Raised by the UI helpers; the runner
 * records it as FAIL with DOM diagnostics for the owning renderer batch,
 * never as a pass and never by widening the wait.
 */
export class ContractGap extends Error {
  constructor(surface, detail = "") {
    super(`UI contract gap at "${surface}"${detail ? `: ${detail}` : ""}`);
    this.name = "ContractGap";
    this.surface = surface;
  }
}
