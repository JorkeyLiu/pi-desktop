import {
  AGENT_RPC_METHODS,
  IPC,
  isValidAgentOrganization,
  type AgentCreateInput,
  type AgentEnabledQuery,
  type AgentMove,
  type AgentOrganization,
  type AgentReadResult,
  type AgentRevealParams,
  type AgentRevealResult,
  type AgentScopeQuery,
  type AgentTarget,
  type AgentUpdatePayload,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type AgentDefinitionIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  optionalWorkspaceRoot: () => Promise<string | null>;
  stripWinLongPrefix: (path: string) => string;
  showItemInFolder: (path: string) => void;
  sendToRenderer: (channel: string, payload?: unknown) => void;
};

/**
 * Register unified Agent definition channels (prompt + tools + model
 * preferences per definition, plus the organization parent forest).
 *
 * All definitions live behind the host `agents.*` RPC family; Electron only
 * forwards scope-resolved params and republishes change events. The reveal
 * channel resolves the definition through `agents.read` and shows its
 * host-reported source file in the OS file manager; no renderer-supplied
 * path ever reaches the shell.
 */
export function registerAgentDefinitionIpc({
  registrar,
  getHost,
  optionalWorkspaceRoot,
  stripWinLongPrefix,
  showItemInFolder,
  sendToRenderer,
}: AgentDefinitionIpcDependencies): void {
  let host: HostProcess | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      return fn(...args);
    });
  };

  /**
   * Project scope for reads and writes. `projectPath: null` is an explicit
   * global request and never falls back to the active project; a missing key
   * keeps the historical "active workspace root" default.
   */
  const scopeQuery = async (
    request?: AgentScopeQuery | null,
  ): Promise<{ projectPath?: string }> => {
    if (request && "projectPath" in request && request.projectPath === null) return {};
    const trimmed = request?.projectPath?.trim();
    if (trimmed) return { projectPath: trimmed };
    const root = await optionalWorkspaceRoot().catch(() => null);
    return root?.trim() ? { projectPath: root.trim() } : {};
  };

  /**
   * Scope resolution for handlers addressing one stored definition at its
   * own level (`AgentTarget`): an explicit `scope` decides the level and
   * `projectPath` is only secondary (a project scope without a path falls
   * back to the active workspace root). Without a scope, the historical
   * `scopeQuery` semantics apply: explicit `projectPath: null` is global,
   * a string names the project, and a missing key uses the workspace root.
   */
  const targetScopeQuery = async (
    request?: { scope?: "global" | "project"; projectPath?: string | null } | null,
  ): Promise<{ scope?: "global" | "project"; projectPath?: string }> => {
    if (request?.scope === "global") return { scope: "global" };
    if (request?.scope === "project") {
      const trimmed = request.projectPath?.trim();
      if (trimmed) return { scope: "project", projectPath: trimmed };
      const root = await optionalWorkspaceRoot().catch(() => null);
      return root?.trim() ? { scope: "project", projectPath: root.trim() } : { scope: "project" };
    }
    return scopeQuery(request ? { projectPath: request.projectPath } : undefined);
  };

  /** Only that surface changed: unrelated capability surfaces must not refetch. */
  const notifyDefinitionChanged = () => {
    sendToRenderer(IPC.event.agentChanged, { kind: "definition" });
  };
  const notifyOrganizationChanged = () => {
    sendToRenderer(IPC.event.agentChanged, { kind: "organization" });
  };

  handle(IPC.invoke.agentList, async (query?: AgentScopeQuery | null) => {
    if (!host) throw new Error("host unavailable");
    return host.call(AGENT_RPC_METHODS.list, await scopeQuery(query));
  });

  /**
   * The effective catalog for one project context: builtin plus global and
   * project definitions, merged with project shadowing global shadowing
   * builtin, plus the organization forest. `projectPath: null` answers the
   * global catalog.
   */
  handle(IPC.invoke.agentCatalog, async (query?: AgentScopeQuery | null) => {
    if (!host) throw new Error("host unavailable");
    const resolved = await scopeQuery(query);
    const result = await host.call<{ agents: unknown[]; diagnostics: unknown[] }>(
      AGENT_RPC_METHODS.catalog,
      resolved,
    );
    return {
      ...result,
      projectPath: resolved.projectPath ?? null,
    };
  });

  handle(IPC.invoke.agentRead, async (payload: ({ id: string } & AgentScopeQuery) | undefined) => {
    if (!host) throw new Error("host unavailable");
    if (!payload?.id?.trim()) throw new Error("agent id required");
    return host.call(AGENT_RPC_METHODS.read, {
      id: payload.id,
      ...(await scopeQuery({ projectPath: payload.projectPath ?? null })),
    });
  });

  /**
   * Show one definition's source file in the OS file manager. The path comes
   * from the host's `agents.read` result (`agent.source.path`), never from
   * the renderer, so this channel cannot reveal arbitrary locations; a
   * builtin definition (absent path) has no file to show.
   */
  handle(
    IPC.invoke.agentReveal,
    async (payload: AgentRevealParams | undefined) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("agent id required");
      const resolvedScope = await targetScopeQuery(payload);
      const res = await host.call<AgentReadResult>(AGENT_RPC_METHODS.read, {
        id: payload.id,
        ...(resolvedScope.projectPath ? { projectPath: resolvedScope.projectPath } : {}),
      });
      const path = res.agent?.source?.path;
      if (!path) throw new Error("agent not found");
      showItemInFolder(stripWinLongPrefix(path));
      const result: AgentRevealResult = { ok: true };
      return result;
    },
  );

  handle(IPC.invoke.agentCreate, async (agent: AgentCreateInput | undefined) => {
    if (!host) throw new Error("host unavailable");
    const { projectPath, ...rest } = agent ?? {};
    // An explicit scope decides the level; the project only matters for one.
    const scope = await scopeQuery({ projectPath: projectPath ?? null });
    const res = await host.call(AGENT_RPC_METHODS.create, { ...rest, ...scope });
    notifyDefinitionChanged();
    return res;
  });

  handle(
    IPC.invoke.agentUpdate,
    async (payload: AgentUpdatePayload | undefined) => {
      if (!host) throw new Error("host unavailable");
      const { targetId, scope, projectPath, ...rest } = payload ?? ({} as AgentUpdatePayload);
      if (!targetId?.trim()) throw new Error("agent targetId required");
      // `targetId` addresses the document as it exists now; scope resolves
      // through the shared target-scope rule (scope first, projectPath as
      // the project context) so a same-id definition at the other level is
      // not modified, mirroring create/read.
      const res = await host.call(AGENT_RPC_METHODS.update, {
        targetId,
        ...rest,
        ...(await targetScopeQuery({ scope, projectPath })),
      });
      notifyDefinitionChanged();
      return res;
    },
  );

  handle(
    IPC.invoke.agentRemove,
    async (payload: ({ id: string } & AgentTarget) | undefined) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("agent id required");
      const res = await host.call(AGENT_RPC_METHODS.remove, {
        id: payload.id,
        ...(await targetScopeQuery(payload)),
      });
      notifyDefinitionChanged();
      return res;
    },
  );

  /**
   * Toggle activation without touching the definition document. The query is
   * the same `{ level, projectPath }` shape the skill toggle uses: a global
   * row can carry one project's override, a project row has one value.
   */
  handle(
    IPC.invoke.agentSetEnabled,
    async (payload: ({ id: string; enabled: boolean } & AgentEnabledQuery) | undefined) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("agent id required");
      const res = await host.call(AGENT_RPC_METHODS.setEnabled, {
        id: payload.id,
        enabled: payload.enabled === true,
        level: payload.level,
        ...(payload.projectPath ? { projectPath: payload.projectPath } : {}),
      });
      notifyDefinitionChanged();
      return res;
    },
  );

  /** Restore a global row's inherited toggle in one project. */
  handle(
    IPC.invoke.agentResetEnabled,
    async (payload: ({ id: string } & AgentEnabledQuery) | undefined) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("agent id required");
      if (payload.level !== "global" || !payload.projectPath?.trim()) {
        throw new Error("agent reset requires a global row and projectPath");
      }
      const res = await host.call(AGENT_RPC_METHODS.resetEnabled, {
        id: payload.id,
        level: payload.level,
        projectPath: payload.projectPath,
      });
      notifyDefinitionChanged();
      return res;
    },
  );

  /**
   * Move one definition between levels. The host moves the actual file and
   * refuses a destination that already declares the id; no renderer path is
   * accepted, so a move cannot target an arbitrary location.
   */
  handle(IPC.invoke.agentTransfer, async (move: AgentMove | undefined) => {
    if (!host) throw new Error("host unavailable");
    if (!move?.id?.trim()) throw new Error("agent id required");
    const res = await host.call(AGENT_RPC_METHODS.transfer, move);
    notifyDefinitionChanged();
    return res;
  });

  handle(IPC.invoke.agentOrganizationGet, async () => {
    if (!host) throw new Error("host unavailable");
    return host.call(AGENT_RPC_METHODS.organizationGet, {});
  });

  handle(
    IPC.invoke.agentOrganizationSet,
    async (payload: { organization?: AgentOrganization } | undefined) => {
      if (!host) throw new Error("host unavailable");
      const organization = payload?.organization;
      if (
        !organization ||
        typeof organization !== "object" ||
        Array.isArray(organization.parents)
      ) {
        throw new Error("agent organization required");
      }
      // Reject self-parents, cycles, and invalid ids before the host sees the
      // forest; the host re-validates, but a cycle must never persist through
      // a path that only checks shape.
      if (!isValidAgentOrganization(organization)) {
        throw new Error("invalid agent organization");
      }
      const res = await host.call(AGENT_RPC_METHODS.organizationSet, { organization });
      notifyOrganizationChanged();
      return res;
    },
  );
}
