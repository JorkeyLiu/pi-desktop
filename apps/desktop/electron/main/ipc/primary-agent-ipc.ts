import { shell } from "electron";
import { IPC, type PrimaryAgentScopeQuery, type PrimaryAgentUpsertInput } from "@pi-desktop/shared";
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

  /** Project scope for reads. Renderer paths never reach the filesystem; the registry derives the file. */
  const projectQuery = async (
    projectPath?: string,
  ): Promise<PrimaryAgentScopeQuery> => {
    const trimmed = projectPath?.trim();
    if (trimmed) return { projectPath: trimmed };
    const root = await optionalWorkspaceRoot().catch(() => null);
    return root?.trim() ? { projectPath: root.trim() } : {};
  };

  handle(IPC.invoke.primaryAgentList, async (query: PrimaryAgentScopeQuery = {}) => {
    if (!host) throw new Error("host unavailable");
    return host.call("primaryAgents.list", await projectQuery(query.projectPath));
  });

  /**
   * The effective catalog: builtin plus the global and project definitions,
   * merged with project shadowing global shadowing builtin. The renderer
   * needs this to list every candidate and to resolve the prompt that wins
   * each id.
   */
  handle(IPC.invoke.primaryAgentCatalog, async (query: PrimaryAgentScopeQuery = {}) => {
    if (!host) throw new Error("host unavailable");
    const resolved = await projectQuery(query.projectPath);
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
    async (agent: PrimaryAgentUpsertInput & { projectPath?: string }) => {
      if (!host) throw new Error("host unavailable");
      const { projectPath, ...rest } = agent ?? {};
      const query = await projectQuery(projectPath);
      const res = await host.call("primaryAgents.create", {
        agent: { ...rest, ...query },
      });
      sendToRenderer(IPC.event.pluginChanged, { reason: "primaryAgent" });
      return res;
    },
  );

  handle(
    IPC.invoke.primaryAgentUpdate,
    async (payload: { id: string } & PrimaryAgentUpsertInput) => {
      if (!host) throw new Error("host unavailable");
      const { id, ...agent } = payload ?? {};
      if (!id?.trim()) throw new Error("primary agent id required");
      const res = await host.call("primaryAgents.update", { id, agent });
      sendToRenderer(IPC.event.pluginChanged, { reason: "primaryAgent" });
      return res;
    },
  );

  handle(
    IPC.invoke.primaryAgentRead,
    async (payload: { id: string; projectPath?: string }) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("primary agent id required");
      const query = await projectQuery(payload.projectPath);
      return host.call("primaryAgents.read", { id: payload.id, ...query });
    },
  );

  handle(
    IPC.invoke.primaryAgentRemove,
    async (payload: { id: string; scope?: string; projectPath?: string }) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("primary agent id required");
      const query = await projectQuery(payload.projectPath);
      const res = await host.call("primaryAgents.remove", {
        id: payload.id,
        ...(payload.scope ? { scope: payload.scope } : {}),
        ...query,
      });
      sendToRenderer(IPC.event.pluginChanged, { reason: "primaryAgent" });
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
    async (payload: { id: string; scope?: string; projectPath?: string }) => {
      if (!host) throw new Error("host unavailable");
      if (!payload?.id?.trim()) throw new Error("primary agent id required");
      const query = await projectQuery(payload.projectPath);
      const res = await host.call<{
        agent: { path?: string } | null;
      }>("primaryAgents.read", {
        id: payload.id,
        ...(payload.scope ? { scope: payload.scope } : {}),
        ...query,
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
