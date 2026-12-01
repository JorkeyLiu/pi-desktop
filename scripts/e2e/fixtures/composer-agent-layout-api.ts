import type { PrimaryAgentDefinition } from "@pi-desktop/shared";

/**
 * Renderer-free stand-in for `apps/desktop/src/lib/api`: the fixture only needs
 * the primary Agent catalog read and the optional catalog-change event, and a
 * real IPC bridge would drag the whole Electron surface into the isolated
 * layout check.
 */
type CatalogQuery = { projectPath?: string };
type Catalog = { agents: PrimaryAgentDefinition[]; diagnostics: never[] };
type Collaboration = {
  sessionId: string;
  title: string;
  status: "idle";
  observedAt: string;
  recentExchanges: never[];
  createdSessions: never[];
};

let catalog: PrimaryAgentDefinition[] = [];
let projectCatalogs: Record<string, PrimaryAgentDefinition[]> = {};
let manualResolution = false;
let pending: Array<{ resolve: (catalog: Catalog) => void }> = [];
const listeners = new Set<() => void>();

function catalogFor(query?: CatalogQuery): Catalog {
  const scoped = query?.projectPath ? projectCatalogs[query.projectPath] : undefined;
  return { agents: scoped ?? catalog, diagnostics: [] };
}

export const api = {
  primaryAgentCatalog: async (query?: CatalogQuery): Promise<Catalog> => {
    const resolved = catalogFor(query);
    if (!manualResolution) return resolved;
    return await new Promise<Catalog>((resolve) => {
      pending.push({ resolve: () => resolve(resolved) });
    });
  },
  onPrimaryAgentChanged: (listener: () => void): (() => void) => {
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

export function setAgentCatalog(agents: PrimaryAgentDefinition[]): void {
  catalog = agents;
}

export function setProjectCatalog(projectPath: string, agents: PrimaryAgentDefinition[]): void {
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

export function emitPrimaryAgentChanged(): void {
  for (const listener of listeners) listener();
}
