import type {
  AgentCatalog,
  AgentDefinition,
  AgentDefinitionChangeEvent,
  AgentScopeQuery,
} from "@pi-desktop/shared";

/**
 * Renderer-free stand-in for `apps/desktop/src/lib/api`: the fixture only needs
 * the unified Agent catalog read (`agentCatalog`) and the definition-change
 * event, and a real IPC bridge would drag the whole Electron surface into the
 * isolated layout check. Typed with the real shared shapes — no legacy
 * generic stand-ins.
 */
type Collaboration = {
  sessionId: string;
  title: string;
  status: "idle";
  observedAt: string;
  recentExchanges: never[];
  createdSessions: never[];
};

let catalog: AgentDefinition[] = [];
let projectCatalogs: Record<string, AgentDefinition[]> = {};
let manualResolution = false;
let pending: Array<{ resolve: (catalog: AgentCatalog) => void }> = [];
const listeners = new Set<(event: AgentDefinitionChangeEvent) => void>();

function catalogFor(query?: AgentScopeQuery): AgentCatalog {
  const scoped = query?.projectPath ? projectCatalogs[query.projectPath] : undefined;
  return {
    agents: scoped ?? catalog,
    organization: { parents: { general: "default" } },
    diagnostics: [],
  };
}

export const api = {
  agentCatalog: async (query?: AgentScopeQuery): Promise<AgentCatalog> => {
    const resolved = catalogFor(query);
    if (!manualResolution) return resolved;
    return await new Promise<AgentCatalog>((resolve) => {
      pending.push({ resolve: () => resolve(resolved) });
    });
  },
  onAgentDefinitionChanged: (
    listener: (event: AgentDefinitionChangeEvent) => void,
  ): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  // The card's optional collaboration read is outside this fixture's subject;
  // a quiet idle answer keeps it from reporting "unavailable".
  getSessionCollaboration: async (sessionId: string): Promise<Collaboration> => ({
    sessionId,
    title: sessionId,
    status: "idle",
    observedAt: "2026-01-01T00:00:00Z",
    recentExchanges: [],
    createdSessions: [],
  }),
};

export function setAgentCatalog(agents: AgentDefinition[]): void {
  catalog = agents;
}

export function setProjectCatalog(projectPath: string, agents: AgentDefinition[]): void {
  projectCatalogs = { ...projectCatalogs, [projectPath]: agents };
}

export function resetProjectCatalogs(): void {
  projectCatalogs = {};
}

export function setManualResolution(value: boolean): void {
  manualResolution = value;
  if (!value) pending = [];
}

export function pendingCatalogRequests(): number {
  return pending.length;
}

/** Resolve one held catalog read, chosen by request order. */
export function resolveCatalogRequest(index: number): boolean {
  const entry = pending[index];
  if (!entry) return false;
  pending = pending.filter((_value, position) => position !== index);
  entry.resolve();
  return true;
}

export function emitAgentDefinitionChanged(
  event: AgentDefinitionChangeEvent = { kind: "definition" },
): void {
  for (const listener of listeners) listener(event);
}
