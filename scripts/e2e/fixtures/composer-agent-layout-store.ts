/**
 * Minimal `app-store` stand-in for the fixture: the Agent picker only reads
 * `setSettingsTab`, and the check records that the footer row reached it.
 */
const settingsTabs: string[] = [];

type FixtureState = {
  setSettingsTab: (tab: string) => void;
};

const state: FixtureState = {
  setSettingsTab: (tab) => {
    settingsTabs.push(tab);
  },
};

export function useAppStore<T>(selector: (value: FixtureState) => T): T {
  return selector(state);
}

export function settingsTabRequests(): string[] {
  return settingsTabs;
}

export function resetSettingsTabRequests(): void {
  settingsTabs.length = 0;
}
