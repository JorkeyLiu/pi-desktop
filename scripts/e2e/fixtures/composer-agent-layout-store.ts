import type { PrimaryAgentDefinition } from "@pi-desktop/shared";
import {
  loadSidebarPreferences,
  saveSidebarPreferences,
  type ProjectMeta,
} from "../../../apps/desktop/src/lib/sidebar-preferences";
import {
  preferredPrimaryAgentId,
  rememberPrimaryAgentPreference,
} from "../../../apps/desktop/src/lib/primary-agent-preferences";

/**
 * Minimal `app-store` stand-in for the fixture: the Agent picker reads
 * `setSettingsTab` and records an explicit choice through the real preference
 * owner, persisting it to the same local-storage record the app uses.
 */
const settingsTabs: string[] = [];

type AgentMemory = {
  settings: { defaultAgentId: string };
  lastPrimaryAgentId?: string;
  projectMeta: Record<string, ProjectMeta>;
};

const EMPTY_MEMORY = (): AgentMemory => ({
  settings: { defaultAgentId: "default" },
  lastPrimaryAgentId: undefined,
  projectMeta: {},
});

let memory: AgentMemory = EMPTY_MEMORY();

type FixtureState = {
  rememberPrimaryAgent: (agent: Pick<PrimaryAgentDefinition, "id" | "scope">, projectPath?: string) => void;
  resetPrimaryAgentDefaults: () => void;
  setSettingsTab: (tab: string) => void;
};

const state: FixtureState = {
  rememberPrimaryAgent: (agent, projectPath) => {
    const patch = rememberPrimaryAgentPreference(memory, agent, projectPath);
    memory = {
      ...memory,
      ...(patch.lastPrimaryAgentId !== undefined
        ? { lastPrimaryAgentId: patch.lastPrimaryAgentId }
        : {}),
      ...(patch.projectMeta !== undefined ? { projectMeta: patch.projectMeta } : {}),
    };
    saveMemory();
  },
  resetPrimaryAgentDefaults: () => {
    memory = { ...memory, lastPrimaryAgentId: undefined, projectMeta: {} };
    saveMemory();
  },
  setSettingsTab: (tab) => {
    settingsTabs.push(tab);
  },
};

function saveMemory(): void {
  saveSidebarPreferences({
    sessionMeta: {},
    projectMeta: memory.projectMeta,
    lastPrimaryAgentId: memory.lastPrimaryAgentId,
    projectSort: "recent",
    sessionView: { sort: "created", archived: false },
    openProjectPaths: [],
  });
}

export function useAppStore<T>(selector: (value: FixtureState) => T): T {
  return selector(state);
}

export function settingsTabRequests(): string[] {
  return settingsTabs;
}

export function resetSettingsTabRequests(): void {
  settingsTabs.length = 0;
}

export function agentMemory(): AgentMemory {
  return memory;
}

/** Equivalent to the chip's resolution on a fresh composer/session. */
export function preferredAgentFor(projectPath?: string | null): string {
  return preferredPrimaryAgentId(memory, projectPath);
}

/** Load the same persisted record the app reads on the next launch. */
export function reloadAgentMemory(): AgentMemory {
  const stored = loadSidebarPreferences();
  memory = {
    ...memory,
    lastPrimaryAgentId: stored.lastPrimaryAgentId,
    projectMeta: stored.projectMeta,
  };
  return memory;
}

export function resetAgentMemory(): void {
  memory = EMPTY_MEMORY();
  saveMemory();
}
