import { shell } from "electron";
import {
  IPC,
  type PrimaryAgentScopeQuery,
  type PrimaryAgentTarget,
  type PrimaryAgentUpsertInput,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { IpcRegistrar } from "./types";

export type PrimaryAgentIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  optionalWorkspaceRoot: () => Promise<string | null>;
  stripWinLongPrefix: (path: string) => string;
  sendToRenderer: (channel: string, payload?: unknown) => void;
  logger: Pick<Logger, "app">;
};

/**
 * Register user-owned primary Agent (Markdown persona prompt) channels.
 *
 * Definitions are prompt-only: id, name, description, prompt, and scope. File
 * paths always derive from the id and scope on the host side — a
 * renderer-supplied path is never handed to the shell, so reveal cannot be
 * used to open arbitrary locations.
 */
export function registerPrimaryAgentIpc({
  registrar,
  getHost,
  optionalWorkspaceRoot,
  stripWinLongPrefix,
  sendToRenderer,
  logger,
}: PrimaryAgentIpcDependencies): void {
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
   * keeps the historical "active workspace root" default. Renderer paths never
   * reach the filesystem; the registry derives the file.
   */
  const scopeQuery = async (
    request?: PrimaryAgentScopeQuery | null,
  ): Promise<{ projectPath?: string }> => {
    if (request && "projectPath" in request && request.projectPath === null) return {};
    const trimmed = request?.projectPath?.trim();
    if (trimmed) return { projectPath: trimmed };
    const root = await optionalWorkspaceRoot().catch(() => null);
    return root?.trim() ? { projectPath: root.trim() } : {};
  };

  /** Only that catalog changed: unrelated capability surfaces must not refetch. */
  const notifyCatalogChanged = () => {
    sendToRenderer(IPC.event.primaryAgentChanged, { reason: "primaryAgent" });
  };

  handle(IPC.invoke.primaryAgentList, async (query?: PrimaryAgentScopeQuery | null) => {
    if (!host) throw new Error("host unavailable");
    return host.call("primaryAgents.list", await scopeQuery(query));
  });

  /**
   * The effective catalog: builtin plus the global and project definitions,
   * merged with project shadowing global shadowing builtin. The renderer
   * needs this to list every candidate and to resolve the prompt that wins
   * each id. `projectPath: null` answers the global catalog.
   */
  handle(IPC.invoke.primaryAgentCatalog, async (query?: PrimaryAgentScopeQuery | null) => {
    if (!host) throw new Error("host unavailable");
    const resolved = await scopeQuery(query);
    const result = await host.call<{
      agents: unknown[];
      diagnostics: unknown[];
    }>("primaryAgents.catalog", resolved);
    return {
      ...result,
      projectPath: resolved.projectPath ?? null,
    };
  });

  handle(
    IPC.invoke.primaryAgentCreate,
    async (agent: PrimaryAgentUpsertInput | undefined) => {
      if (!host) throw new Error("host unavailable");
      const { projectPath, ...rest } = agent ?? {};
      // An explicit scope decides the file; the project only matters for one.
      const scope = await scopeQuery({ projectPath: projectPath ?? null });
      const res = await host.call("primaryAgents.create", {
        agent: { ...rest, ...scope },
      });
      notifyCatalogChanged();
      return res;
    },
  );

  handle(
    IPC.invoke.primaryAgentUpdate,
    async (payload: (PrimaryAgentUpsertInput & { id: string }) | undefined) => {
      if (!host) throw new Error("host unavailable");
      const { id, ...agent } = payload ?? {};
      if (!id?.trim()) throw new Error("primary agent id required");
      // `scope` and `projectPath` travel verbatim: the record's own stored
      // scope selects the file, so an update cannot retarget a same-id
      // definition at the other scope. The host returns null when the record
      // is gone; the renderer treats that as a failure, not a success.
      const res = await host.call("primaryAgents.update", { id, agent });
      notifyCatalogChanged();
      return res;
    },
  );

  handle(
    IPC.invoke.primaryAgentRead,
    async (payload: ({ id: string } & PrimaryAgentScopeQuery) | undefined) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("primary agent id required");
      return host.call("primaryAgents.read", {
        id: payload.id,
        ...(await scopeQuery({ projectPath: payload.projectPath ?? null })),
      });
    },
  );

  handle(
    IPC.invoke.primaryAgentRemove,
    async (payload: ({ id: string } & PrimaryAgentTarget) | undefined) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("primary agent id required");
      const res = await host.call("primaryAgents.remove", {
        id: payload.id,
        ...(payload.scope ? { scope: payload.scope } : {}),
        ...(await scopeQuery({ projectPath: payload.projectPath ?? null })),
      });
      notifyCatalogChanged();
      return res;
    },
  );

  /**
   * Show a persona file in the OS file manager. The path always comes from
   * the host registry: a renderer-supplied path is never handed to the
   * shell, so this channel cannot be used to reveal arbitrary locations.
   */
  handle(
    IPC.invoke.primaryAgentReveal,
    async (payload: ({ id: string } & PrimaryAgentTarget) | undefined) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("primary agent id required");
      const res = await host.call<{
        agent: { path?: string } | null;
      }>("primaryAgents.read", {
        id: payload.id,
        ...(payload.scope ? { scope: payload.scope } : {}),
        ...(await scopeQuery({ projectPath: payload.projectPath ?? null })),
      });
      const path = res.agent?.path;
      if (!path) {
        logger.app("session", "warn", "primary agent file not found for reveal", {
          data: { id: payload.id },
        });
        throw new Error("primary agent not found");
      }
      shell.showItemInFolder(stripWinLongPrefix(path));
      return { ok: true };
    },
  );
}
