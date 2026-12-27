import { shell } from "electron";
import { isAbsolute, join, relative, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import {
  ErrorCodes,
  IPC,
  announcementAllocator,
  modelConfigImportKey,
  publicModelConfigCandidate,
  draftMatchesExisting,
  providerCreateInputFromDraft,
  isModelConfigImportSource,
  type ModelConfigImportDraft,
  type Mode,
  type AgentId,
  type SessionThinkingLevel,
  type SessionDeleteMessageOptionsResult,
  type SessionDeleteMessagesResult,
  type SessionDeleteMessagesScope,
  type SessionDeleteTailFromResult,
  type AnnouncementHydrateRow,
} from "@pi-desktop/shared";
import {
  convertSession,
  scanAllSources,
  scanModelConfigs,
  type ExternalSessionSummary,
  type ExternalSource,
} from "../importers";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { PluginRuntime } from "../plugin-runtime";
import { readSessionCollaboration } from "../services/session-collaboration";
import { searchSessionsAcrossSources } from "../services/session-search";
import type { IpcRegistrar } from "./types";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts.js";
import { delegationRunsForwarding, historyScopeForwarding, projectChildFactsForwarding, projectChildPayloadsForwarding, runtimeProjectionForwarding } from "./history-scope-forward";

type RuntimeSession = {
  id?: string;
  projectPath?: string | null;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
  [key: string]: unknown;
};

let scannedImportSessions = new Map<string, ExternalSessionSummary>();
let scannedModelConfigs = new Map<string, ModelConfigImportDraft>();

const IMPORT_SOURCES = new Set<ExternalSource>([
  "claude-code",
  "opencode",
  "codex",
  "pi",
]);

/**
 * A positive integer response bound for `session.fork`. `undefined` keeps the
 * legacy whole-transcript answer; anything else that is not a positive integer
 * is rejected before the fork is committed.
 */
function forkResponseBound(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw Object.assign(new Error(`${name} must be a positive integer`), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
  return value;
}

function invalidMessageDelete(reason: string): Error {
  return Object.assign(new Error(reason), {
    errorCode: ErrorCodes.INVALID_ARGUMENT,
  });
}

/**
 * Strict shape for `session.deleteMessages`. Absent scope is the only legacy
 * spelling; a present scope must be one of the three ranges, and
 * `expectedRevision` (a positive integer) is required for `revision` and
 * rejected everywhere else so a stale guard can never be silently ignored.
 */
function parseSessionDeleteMessagesInput(input: unknown): {
  sessionId: string;
  messageId: string;
  scope?: SessionDeleteMessagesScope;
  expectedRevision?: number;
} {
  const record = input && typeof input === "object"
    ? input as Record<string, unknown>
    : {};
  const sessionId = record.sessionId;
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw invalidMessageDelete("sessionId required");
  }
  const messageId = record.messageId;
  if (typeof messageId !== "string" || !messageId.trim()) {
    throw invalidMessageDelete("messageId required");
  }
  const scope = record.scope;
  if (
    scope !== undefined &&
    scope !== "turn" &&
    scope !== "after" &&
    scope !== "revision"
  ) {
    throw invalidMessageDelete("scope must be 'turn', 'after', or 'revision'");
  }
  const expectedRevision = record.expectedRevision;
  if (scope === "revision") {
    if (
      typeof expectedRevision !== "number" ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 1
    ) {
      throw invalidMessageDelete("expectedRevision must be a positive integer");
    }
  } else if (expectedRevision !== undefined) {
    throw invalidMessageDelete("expectedRevision applies only to revision deletions");
  }
  return {
    sessionId,
    messageId,
    ...(scope !== undefined ? { scope: scope as SessionDeleteMessagesScope } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };
}

/**
 * Strict shape for `session.deleteMessageOptions`: exactly the two ids.
 * Any scope field is rejected here so the query can never be mistaken for a
 * deletion request with a guessed range.
 */
function parseSessionDeleteMessageOptionsInput(input: unknown): {
  sessionId: string;
  messageId: string;
} {
  const record = input && typeof input === "object"
    ? input as Record<string, unknown>
    : {};
  for (const key of Object.keys(record)) {
    if (key !== "sessionId" && key !== "messageId") {
      throw invalidMessageDelete(`unsupported deleteMessageOptions field: ${key}`);
    }
  }
  const sessionId = record.sessionId;
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw invalidMessageDelete("sessionId required");
  }
  const messageId = record.messageId;
  if (typeof messageId !== "string" || !messageId.trim()) {
    throw invalidMessageDelete("messageId required");
  }
  return { sessionId, messageId };
}

function importSelectionKey(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const source = Reflect.get(value, "source");
  const externalId = Reflect.get(value, "externalId");
  if (
    typeof source !== "string" ||
    !IMPORT_SOURCES.has(source as ExternalSource) ||
    typeof externalId !== "string" ||
    !externalId
  ) {
    return null;
  }
  return `${source}:${externalId}`;
}

function rejectNativeMutation(sessionId: unknown, action: string): void {
  if (typeof sessionId === "string" && sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error(`Native Pi session ${action} is not supported`), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
}

function modelConfigSelectionKey(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const source = Reflect.get(value, "source");
  const externalId = Reflect.get(value, "externalId");
  if (
    !isModelConfigImportSource(source) ||
    typeof externalId !== "string" ||
    !externalId
  ) {
    return null;
  }
  return modelConfigImportKey(source, externalId);
}

export type SessionIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  activeTurns: ReadonlyMap<string, string>;
  sessionProjects: Map<string, string | null>;
  persistenceOutbox: PersistenceOutbox;
  logger: Pick<Logger, "app">;
  plugins: Pick<PluginRuntime, "broadcastEvent">;
  sessionCapabilityContext: () => Promise<{ providers: any; defaults: any }>;
  enrichSession: (session: any, providers: any, defaults: any) => any;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  stripWinLongPrefix: (path: string) => string;
};

export function registerSessionIpc({
  registrar,
  getHost,
  getSidecar,
  dataDir,
  activeTurns,
  sessionProjects,
  persistenceOutbox,
  logger,
  plugins,
  sessionCapabilityContext,
  enrichSession,
  acquireSessionOperation,
  stripWinLongPrefix,
}: SessionIpcDependencies): void {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      return fn(...args);
    });
  };

  const seedAnnouncementAllocator = async (
    sessionId: string,
    rows?: readonly AnnouncementHydrateRow[],
  ): Promise<void> => {
    if (!host || !sessionId) return;
    try {
      const result = await host.call<{ seed?: unknown }>("session.announceSeed", { id: sessionId });
      const seed = result?.seed;
      if (typeof seed === "number" && Number.isSafeInteger(seed) && seed > 0) {
        announcementAllocator.seed(sessionId, seed);
      }
    } catch (error) {
      // An older host has no seed RPC; the live allocator still starts at 1.
      // Boundary: the insert guard only rescues display order — coordinates
      // are write-once, so rows stamped from an unseeded allocator persist
      // small reused numbers that the guard cannot rewrite. Warn so a
      // missed seed is diagnosable instead of silent.
      logger.app("session", "warn", "announceOrder seed failed; allocator stays unseeded", {
        sessionId,
        data: String(error),
      });
    }
    // Eager best-effort restore from rows this very read already fetched —
    // never an extra fetch on the open path. Inputs outside this page stay
    // unregistered until the envelope that needs them hydrates by id.
    if (rows?.length && announcementAllocator.isSeeded(sessionId)) {
      try {
        announcementAllocator.hydrate(sessionId, rows);
      } catch (error) {
        logger.app("session", "warn", "announcement hydrate from fetched page failed", {
          sessionId,
          data: String(error),
        });
      }
    }
  };

  /**
   * Fence a physical tail cut exactly like a transcript replacement: drain
   * this session's queued appends, drop what could not land, and dispose the
   * live agent before the host truncates. A row queued after the fence cannot
   * cross the cut and resurrect the deleted tail.
   */
  const prepareSessionTailDelete = async (sessionId: string): Promise<void> => {
    await persistenceOutbox.prepareSessionReplacement(sessionId, () => host);
    if (sidecar) {
      sidecar.clearProjectInstructionRoot(sessionId);
      sidecar.clearVendorAuthBindings(sessionId);
      await sidecar
        .call("agent.disposeSession", { sessionId })
        .catch(() => undefined);
    }
  };

  handle(IPC.invoke.sessionSearch, async (input) => {
    if (!host) throw new Error("host unavailable");
    return searchSessionsAcrossSources(host, sidecar, input);
  });
  handle(IPC.invoke.sessionSearchContext, async (input) => {
    if (!host) throw new Error("host unavailable");
    return host.call("search.context", input);
  });
  handle(IPC.invoke.todosGet, async (input: { sessionId?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    if (typeof input.sessionId !== "string" || !input.sessionId.trim()) {
      throw Object.assign(new Error("sessionId is required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return host.call("todos.get", { sessionId: input.sessionId });
  });
  handle(IPC.invoke.sessionList, async () => {
    if (!host) throw new Error("host unavailable");
    const [result, native, { providers, defaults }] = await Promise.all([
      host.call<{ sessions: RuntimeSession[] }>("session.list"),
      sidecar
        ? sidecar.call<{ sessions: RuntimeSession[] }>("native.session.list").catch(() => ({ sessions: [] }))
        : Promise.resolve({ sessions: [] }),
      sessionCapabilityContext(),
    ]);
    return {
      ...result,
      sessions: [
        ...result.sessions.map((session) => ({
          ...enrichSession(session, providers, defaults),
          source: "desktop",
        })),
        ...native.sessions,
        ...(getActiveRemoteHostsBoot()?.sessionSummaries() ?? []),
      ].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
    };
  });
  handle(IPC.invoke.sessionCreate, async (input = {}) => {
    if (!host) throw new Error("host unavailable");
    const capabilityPromise = sessionCapabilityContext();
    const res = await host.call<{ session?: (RuntimeSession & { id?: string }) | null }>(
      "session.create",
      input,
    );
    logger.app("session", "info", "session created", { sessionId: res.session?.id });
    if (!res.session) return res;
    if (res.session.id) await seedAnnouncementAllocator(res.session.id, (res.session as { messages?: AnnouncementHydrateRow[] }).messages);
    const { providers, defaults } = await capabilityPromise;
    return { ...res, session: enrichSession(res.session, providers, defaults) };
  });
  handle(
    IPC.invoke.sessionFork,
    async (
      input: {
        sessionId?: string;
        title?: string;
        throughMessageId?: string;
        /** Newest-page bound for the answer; the host stores the child in full. */
        messageLimit?: number;
        /** Per-field character bound for the returned page. */
        contentLimit?: number;
      } = {},
    ) => {
      const sessionId = String(input.sessionId ?? "").trim();
      if (sessionId.startsWith("native-pi:")) {
        // Native forks read the canonical JSONL and publish a new child file in
        // the sidecar; the Rust host and the Desktop queue are never involved.
        if (!sidecar) throw new Error("sidecar unavailable");
        const title = typeof input.title === "string" ? input.title.trim().replace(/\s+/g, " ").slice(0, 200) : "";
        const throughMessageId =
          typeof input.throughMessageId === "string" ? input.throughMessageId.trim() : "";
        if (throughMessageId.length > 256) {
          throw Object.assign(new Error("throughMessageId is too long"), {
            errorCode: ErrorCodes.INVALID_ARGUMENT,
          });
        }
        const result = await sidecar.call<{ session?: RuntimeSession | null }>(
          "native.session.fork",
          {
            id: sessionId,
            ...(title ? { title } : {}),
            ...(throughMessageId ? { throughMessageId } : {}),
          },
        );
        logger.app("session", "info", "native session forked", {
          sessionId: (result.session as { id?: string } | null)?.id,
          data: { sourceSessionId: sessionId },
        });
        return result;
      }
      if (!host) throw new Error("host unavailable");
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (activeTurns.has(sessionId) && !String(input.throughMessageId ?? "").trim()) {
        throw Object.assign(new Error("Cannot fork a running session"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      // The renderer asks for the newest page only, so a long branch does not
      // cross the IPC boundary twice. Both bounds are optional: without them the
      // host answers with the legacy whole transcript.
      const messageLimit = forkResponseBound(input.messageLimit, "messageLimit");
      const contentLimit = forkResponseBound(input.contentLimit, "contentLimit");
      // Resolve enrichment before the mutation so a provider-list failure
      // cannot report a failed IPC after the child has already been committed.
      const { providers, defaults } = await sessionCapabilityContext();
      let result: { session?: RuntimeSession | null };
      try {
        result = await host.call("session.fork", {
          sessionId,
          title: String(input.title ?? "").trim() || undefined,
          throughMessageId:
            String(input.throughMessageId ?? "").trim() || undefined,
          ...(messageLimit === undefined ? {} : { messageLimit }),
          ...(contentLimit === undefined ? {} : { contentLimit }),
        });
      } catch (error: any) {
        if (error?.data?.errorCode === ErrorCodes.CONFLICT) {
          throw Object.assign(new Error("Cannot fork a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        throw error;
      }
      if (!result.session) return result;
      logger.app("session", "info", "session forked", {
        sessionId: (result.session as { id?: string }).id,
        data: { sourceSessionId: sessionId },
      });
      // The fork copies the source transcript's coordinates, so the child
      // session seeds from the same durable max before any live row stamps.
      if ((result.session as { id?: string }).id) {
        await seedAnnouncementAllocator((result.session as { id?: string }).id!, (result.session as { messages?: AnnouncementHydrateRow[] }).messages);
      }
      return {
        ...result,
        session: enrichSession(result.session, providers, defaults),
      };
    },
  );
  handle(
    IPC.invoke.sessionGet,
    async (
      input:
        | string
        | {
            id?: string;
            messageBefore?: number;
            messageAround?: string;
            messageLimit?: number;
            contentLimit?: number;
            /** Which rows a read may select; validated below per backend. */
            historyScope?: unknown;
            /** Canonical presentation order; only meaningful with a scope. */
            announceOrder?: unknown;
            /** Reduced child payloads; only a bounded latest main read forwards it. */
            projectChildPayloads?: unknown;
            /** Child-run-facts display projection; only a bounded latest main read forwards it. */
            projectChildFacts?: unknown;
            /** Independent delegation records; only rides an eligible facts or runtime read. */
            delegationRuns?: unknown;
            /** Runtime cold-start projection; only the unbounded unscoped read forwards it. */
            runtimeProjection?: unknown;
          },
    ) => {
      if (!host) throw new Error("host unavailable");
      const request = typeof input === "string" ? { id: input } : input ?? {};
      const id = String(request.id ?? "").trim();
      if (!id) throw new Error("session id required");
      if (id.startsWith("native-pi:")) {
        if (!sidecar) throw new Error("sidecar unavailable");
        // Native Pi answers the legacy physical transcript: it has no scoped
        // read, so the field is dropped here and the renderer keeps its legacy
        // behavior on the missing echo instead of filtering the answer.
        const {
          historyScope: _nativeScope,
          announceOrder: _nativeAnnounceOrder,
          projectChildPayloads: _nativeProjectChildPayloads,
          projectChildFacts: _nativeProjectChildFacts,
          delegationRuns: _nativeDelegationRuns,
          runtimeProjection: _nativeRuntimeProjection,
          ...nativeRequest
        } = request;
        return sidecar.call("native.session.get", { id, ...nativeRequest });
      }
      const historyScope = historyScopeForwarding(request.historyScope, "host");
      // The renderer publishes a delegate's live `Task` dispatch immediately,
      // while host-core receives that row only when the persistence outbox
      // drains it. A delegation-scoped read issued in that window would answer
      // "no such chain" for a chain the app is already showing, so wait for the
      // appends this session already had queued before reading. The fence is
      // per session: work queued ahead of it still drains in order, but an
      // unrelated conversation, or a row appended afterwards, cannot extend the
      // read. A pause or a quarantined append is logged rather than raised: a
      // persistence problem must not turn a readable session into a failed read.
      if (historyScope.historyScope?.kind === "delegation") {
        try {
          const fence = await persistenceOutbox.waitForSession(id, () => host);
          if (fence.remaining > 0 || fence.failed > 0) {
            logger.app("session", "warn", "scoped history outbox fence incomplete", {
              sessionId: id,
              data: {
                pending: fence.remaining,
                failed: fence.failed,
                paused: fence.paused,
              },
            });
          }
        } catch (error) {
          logger.app("session", "warn", "scoped history outbox fence failed", {
            sessionId: id,
            data: String(error),
          });
        }
      }
      const [result, { providers, defaults }] = await Promise.all([
        host.call<{ session?: RuntimeSession | null }>("session.get", {
          id,
          ...(typeof request.messageAround === "string" && request.messageAround.trim()
            ? { messageAround: request.messageAround }
            : {}),
          ...(Number.isInteger(request.messageBefore) && request.messageBefore! >= 0
            ? { messageBefore: request.messageBefore }
            : {}),
          ...(Number.isInteger(request.messageLimit) && request.messageLimit! > 0
            ? { messageLimit: request.messageLimit }
            : {}),
          ...(Number.isInteger(request.contentLimit) && request.contentLimit! > 0
            ? { contentLimit: request.contentLimit }
            : {}),
          ...historyScope,
          ...projectChildPayloadsForwarding({
            projectChildPayloads: request.projectChildPayloads,
            historyScope: historyScope.historyScope,
            messageLimit: request.messageLimit,
            messageBefore: request.messageBefore,
            messageAround: request.messageAround,
            announceOrder: request.announceOrder,
          }, "host"),
          ...projectChildFactsForwarding({
            projectChildFacts: request.projectChildFacts,
            historyScope: historyScope.historyScope,
            messageLimit: request.messageLimit,
            messageBefore: request.messageBefore,
            messageAround: request.messageAround,
            announceOrder: request.announceOrder,
          }, "host"),
          ...(request.announceOrder === true && historyScope.historyScope
            ? { announceOrder: true }
            : {}),
          ...runtimeProjectionForwarding({
            runtimeProjection: request.runtimeProjection,
            historyScope: historyScope.historyScope,
            messageLimit: request.messageLimit,
            messageBefore: request.messageBefore,
            messageAround: request.messageAround,
            announceOrder: request.announceOrder,
            contentLimit: request.contentLimit,
          }, "host"),
          ...delegationRunsForwarding({
            delegationRuns: request.delegationRuns,
            projectChildFacts: request.projectChildFacts,
            runtimeProjection: request.runtimeProjection,
            historyScope: historyScope.historyScope,
            messageLimit: request.messageLimit,
            messageBefore: request.messageBefore,
            messageAround: request.messageAround,
            announceOrder: request.announceOrder,
            contentLimit: request.contentLimit,
          }, "host"),
        }),
        sessionCapabilityContext(),
      ]);
      // Every host read of an existing session is the normal open path
      // (main read, prefetch, scoped delegate read, empty-window reread),
      // so it seeds the allocator from the host's durable max exactly like
      // sessionOpen: after a restart the next live row must stamp above
      // every coordinate already on disk, never reuse small numbers. The
      // native-pi branch above returns early and never seeds — it has no
      // host allocator coordinate space. This seed is also the primary
      // defense in sparse/paged windows: the insert guard cannot fire
      // there when the reused coordinate's original row is outside the
      // window, so only a correct seed prevents the misplacement.
      if (result.session) await seedAnnouncementAllocator(id, (result.session as { messages?: AnnouncementHydrateRow[] }).messages);
      return result.session
        ? { ...result, session: enrichSession(result.session, providers, defaults) }
        : result;
    },
  );
  handle(IPC.invoke.sessionCollaboration, async (input?: { sessionId?: unknown }) => {
    if (!host) throw new Error("host unavailable");
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    rejectNativeMutation(sessionId, "collaboration");
    if (!sessionId || sessionId.length > 256) {
      throw Object.assign(new Error("sessionId must be a non-empty string of at most 256 characters"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return readSessionCollaboration(host, sidecar, sessionId);
  });
  handle(IPC.invoke.sessionOpen, async (rawSessionId: string) => {
    if (!host) throw new Error("host unavailable");
    const sessionId = String(rawSessionId ?? "").trim();
    if (!sessionId) throw new Error("session id required");
    if (sessionId.startsWith("native-pi:")) {
      if (!sidecar) throw new Error("sidecar unavailable");
      return sidecar.call("native.session.get", { id: sessionId, messageLimit: 1 });
    }
    const [result, { providers, defaults }] = await Promise.all([
      host.call<{ session?: RuntimeSession | null }>("session.get", {
        id: sessionId,
        messageLimit: 1,
      }),
      sessionCapabilityContext(),
    ]);
    if (!result.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    await seedAnnouncementAllocator(sessionId, (result.session as { messages?: AnnouncementHydrateRow[] }).messages);
    return { ...result, session: enrichSession(result.session, providers, defaults) };
  });
  handle(IPC.invoke.sessionDelete, async (id: string) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi sessions cannot be deleted from PI-Desktop"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!host) throw new Error("host unavailable");
    const res = await host.call("session.delete", { id });
    await persistenceOutbox.dropSession(id);
    // Drop the session's pi-agent so a later session with the same id (or a
    // stale runtime) can't answer with this session's context.
    if (sidecar) {
      sidecar.clearProjectInstructionRoot(id);
      sidecar.clearVendorAuthBindings(id);
      await sidecar
        .call("agent.disposeSession", { sessionId: id })
        .catch(() => undefined);
    }
    sessionProjects.delete(id);
    logger.app("session", "info", "session deleted", { sessionId: id });
    return res;
  });
  handle(IPC.invoke.sessionRename, async (id: string, title: string) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi session rename is not supported"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!host) throw new Error("host unavailable");
    return host.call("session.rename", { id, title });
  });
  handle(IPC.invoke.sessionDeriveTitle, async (id: string, title: string) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi session title derivation is not supported"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!host) throw new Error("host unavailable");
    return host.call("session.deriveTitle", { id, title });
  });
  handle(
    IPC.invoke.sessionMoveProject,
    async (input: { sessionId?: string; projectPath?: string } = {}) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input.sessionId ?? "").trim();
      rejectNativeMutation(sessionId, "project move");
      const projectPath = String(input.projectPath ?? "").trim();
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (!projectPath) {
        throw Object.assign(new Error("projectPath required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const releaseSessionOperation = await acquireSessionOperation(sessionId);
      try {
      if (activeTurns.has(sessionId)) {
        throw Object.assign(new Error("Cannot move a running session"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      let result: { session?: (RuntimeSession & { projectPath?: string | null }) | null };
      try {
        result = await host.call("session.moveProject", { sessionId, projectPath });
      } catch (error: any) {
        // The durable running-turn guard can still reject a session whose turn
        // began between the check above and the host call.
        if (error?.data?.errorCode === ErrorCodes.CONFLICT) {
          throw Object.assign(new Error("Cannot move a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        throw error;
      }
      if (!result.session) return result;
      const movedProjectPath = result.session.projectPath?.trim() || null;
      sessionProjects.set(sessionId, movedProjectPath);
      // The live pi-agent caches the project instruction root and vendor auth
      // bindings. Drop it after a successful move so the next turn is rebuilt
      // from the moved session's own project instead of the previous one.
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
        if (movedProjectPath) {
          sidecar.setProjectInstructionRoot(sessionId, movedProjectPath);
        }
      }
      const { providers, defaults } = await sessionCapabilityContext();
      logger.app("session", "info", "session project moved", {
        sessionId,
        data: { projectPath: movedProjectPath },
      });
      return {
        ...result,
        session: enrichSession(result.session, providers, defaults),
      };
      } finally {
        releaseSessionOperation();
      }
    },
  );
  handle(
    IPC.invoke.sessionDeleteMessages,
    async (input: unknown) => {
      if (!host) throw new Error("host unavailable");
      const { sessionId, messageId, scope, expectedRevision } =
        parseSessionDeleteMessagesInput(input);
      rejectNativeMutation(sessionId, "message deletion");
      // Land this session's pending appends before the host reads its canonical
      // transcript. The fence is session-scoped: an unrelated conversation's
      // backlog — or a pause waiting on one — neither delays this delete nor
      // changes what the cut sees, and this conversation's own rows still land
      // in queue order. A fence that cannot finish is logged, not raised: the
      // deletion removes those rows either way, and a persistence problem must
      // not turn a user delete into a failed call.
      // Drop the queue only after deletion succeeds: a failed delete keeps its
      // retryable rows instead of losing them to a pre-emptive drop.
      const fence = await persistenceOutbox.waitForSession(sessionId, () => host);
      if (fence.remaining > 0 || fence.failed > 0) {
        logger.app("persistence", "warn", "message deletion outbox fence incomplete", {
          sessionId,
          data: { pending: fence.remaining, failed: fence.failed, paused: fence.paused },
        });
      }
      // An explicit scope never touches the legacy method: an older host
      // that has no scoped deletion answers the unknown method with a
      // protocol error instead of silently applying the legacy turn cut.
      const result = await host.call<SessionDeleteMessagesResult>(
        scope === undefined
          ? "session.deleteMessages"
          : "session.deleteMessagesScoped",
        scope === undefined
          ? { sessionId, messageId }
          : {
              sessionId,
              messageId,
              scope,
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            },
      );
      await persistenceOutbox.dropSession(sessionId);
      // Drop the live pi-agent so the next prompt reseeds from the authoritative
      // transcript instead of replaying the deleted rows in memory.
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
      }
      return result;
    },
  );
  handle(
    IPC.invoke.sessionDeleteMessageOptions,
    async (input: unknown) => {
      if (!host) throw new Error("host unavailable");
      const { sessionId, messageId } = parseSessionDeleteMessageOptionsInput(input);
      rejectNativeMutation(sessionId, "delete option lookup");
      // Land this session's pending appends first, exactly as deletion does,
      // so availability is selected from the same canonical rows a following
      // delete would cut. The query never drops the outbox or the live agent.
      const fence = await persistenceOutbox.waitForSession(sessionId, () => host);
      if (fence.remaining > 0 || fence.failed > 0) {
        logger.app("persistence", "warn", "delete options outbox fence incomplete", {
          sessionId,
          data: { pending: fence.remaining, failed: fence.failed, paused: fence.paused },
        });
      }
      // An older host has no such method and answers unknown-method; there is
      // deliberately no legacy fallback to guess scopes from the renderer.
      return host.call<SessionDeleteMessageOptionsResult>("session.deleteMessageOptions", {
        sessionId,
        messageId,
      });
    },
  );
  handle(
    IPC.invoke.sessionReplaceMessages,
    async (input: { sessionId: string; messages: unknown[] }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      if (!sessionId) throw new Error("sessionId required");
      rejectNativeMutation(sessionId, "transcript replacement");
      await persistenceOutbox.prepareSessionReplacement(sessionId, () => host);
      // Drop the live pi-agent so the next prompt reseeds from the truncated
      // transcript instead of replaying the discarded branch in memory.
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
      }
      return host.call("session.replaceMessages", {
        sessionId,
        messages: input.messages ?? [],
      });
    },
  );
  handle(
    IPC.invoke.sessionDeleteTailFrom,
    async (input: { sessionId: string; anchorMessageId: string }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      const anchorMessageId = String(input?.anchorMessageId || "");
      if (!sessionId) throw new Error("sessionId required");
      if (!anchorMessageId) throw new Error("anchorMessageId required");
      rejectNativeMutation(sessionId, "transcript tail deletion");
      await prepareSessionTailDelete(sessionId);
      return host.call<SessionDeleteTailFromResult>("session.deleteTailFrom", {
        sessionId,
        anchorMessageId,
      });
    },
  );
  handle(
    IPC.invoke.sessionSaveRevision,
    async (input: {
      sessionId: string;
      rootUserId: string;
      messages: unknown[];
      makeActive?: boolean;
    }) => {
      if (!host) throw new Error("host unavailable");
      rejectNativeMutation(input?.sessionId, "revision save");
      return host.call("session.saveRevision", {
        sessionId: String(input?.sessionId || ""),
        rootUserId: String(input?.rootUserId || ""),
        messages: input?.messages ?? [],
        makeActive: input?.makeActive === true,
      });
    },
  );
  handle(
    IPC.invoke.sessionListRevisions,
    async (input: { sessionId: string; rootUserId: string }) => {
      if (!host) throw new Error("host unavailable");
      rejectNativeMutation(input?.sessionId, "revision listing");
      return host.call("session.listRevisions", {
        sessionId: String(input?.sessionId || ""),
        rootUserId: String(input?.rootUserId || ""),
      });
    },
  );
  handle(
    IPC.invoke.sessionActivateRevision,
    async (input: {
      sessionId: string;
      rootUserId: string;
      revisionIndex: number;
      prefix?: unknown[];
    }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      rejectNativeMutation(sessionId, "revision activation");
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
      }
      return host.call("session.activateRevision", {
        sessionId,
        rootUserId: String(input?.rootUserId || ""),
        revisionIndex: Number(input?.revisionIndex || 0),
        prefix: input?.prefix ?? [],
      });
    },
  );
  handle(IPC.invoke.sessionGetScratchPath, async (input: { sessionId: string }) => {
    rejectNativeMutation(input?.sessionId, "scratch access");
    if (!host) throw new Error("host unavailable");
    return host.call<{ path: string }>("session.getScratchPath", {
      sessionId: String(input?.sessionId || ""),
    });
  });
  handle(IPC.invoke.sessionOpenScratchPath, async (input: { sessionId: string }) => {
    rejectNativeMutation(input?.sessionId, "scratch access");
    if (!host) throw new Error("host unavailable");
    const sessionId = String(input?.sessionId || "").trim();
    const result = await host.call<{ path: string }>("session.getScratchPath", {
      sessionId,
    });
    const scratchPath = resolve(String(result?.path ?? ""));
    const scratchRoot = resolve(join(dataDir, "scratch"));
    const rel = relative(scratchRoot, scratchPath);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw Object.assign(new Error("invalid session id"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    mkdirSync(scratchPath, { recursive: true });
    const openError = await shell.openPath(stripWinLongPrefix(scratchPath));
    if (openError) throw new Error(openError);
    return { ok: true, path: scratchPath };
  });
  handle(
    IPC.invoke.sessionConfigure,
    async (
      id: string,
      config: {
        agentId?: AgentId;
        /** @deprecated Wire echo; new callers send `agentId`. */
        mode?: Mode;
        providerId?: string;
        modelId?: string;
        thinkingLevel?: SessionThinkingLevel;
        permissionMode?: "inherit" | "ask" | "accept-edits" | "auto";
      },
    ) => {
      rejectNativeMutation(id, "configuration");
      if (!host) throw new Error("host unavailable");
      const result = await host.call<{ session?: RuntimeSession | null }>(
        "session.configure",
        { id, ...config },
      );
      if (!result.session) return result;
      const { providers, defaults } = await sessionCapabilityContext();
      const session = enrichSession(result.session, providers, defaults);
      if (
        config.providerId !== undefined ||
        config.modelId !== undefined ||
        config.thinkingLevel !== undefined
      ) {
        const modelKey =
          session.providerId && session.modelId
            ? `${session.providerId}/${session.modelId}`
            : null;
        plugins.broadcastEvent("session:modelChanged", [
          {
            sessionId: id,
            modelKey,
            thinkingLevel: session.thinkingLevel,
          },
        ]);
      }
      return { ...result, session };
    },
  );

  handle(IPC.invoke.sessionImportScan, async () => {
    const { sessions, truncated } = await scanAllSources();
    scannedImportSessions = new Map(
      sessions.map((session) => [`${session.source}:${session.externalId}`, session]),
    );
    return {
      sessions: sessions.map(({ filePath: _filePath, ...candidate }) => candidate),
      ...(Object.keys(truncated).length > 0 ? { truncated } : {}),
    };
  });

  handle(
    IPC.invoke.sessionImportRun,
    async (selections: unknown) => {
      if (!host) throw new Error("host unavailable");
      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const items = Array.isArray(selections) ? selections : [];
      for (const selection of items) {
        const key = importSelectionKey(selection);
        const item = key ? scannedImportSessions.get(key) : undefined;
        if (!item) {
          failed += 1;
          logger.app("session", "warn", "session import selection rejected", {
            data: { reason: "candidate was not returned by the latest scan" },
          });
          continue;
        }
        try {
          const converted = await convertSession(item);
          const res = await host.call<{ imported?: boolean }>("session.import", {
            session: converted.session,
            messages: converted.messages,
          });
          if (res.imported) imported += 1;
          else skipped += 1;
        } catch (e) {
          failed += 1;
          logger.app("session", "warn", "session import failed", {
            data: { source: item?.source, externalId: item?.externalId, error: String(e) },
          });
        }
      }
      logger.app("session", "info", "session import finished", {
        data: { imported, skipped, failed },
      });
      return { imported, skipped, failed };
    },
  );

  handle(IPC.invoke.modelConfigImportScan, async () => {
    const drafts = await scanModelConfigs();
    scannedModelConfigs = new Map(
      drafts.map((draft) => [modelConfigImportKey(draft.source, draft.externalId), draft]),
    );
    return { providers: drafts.map(publicModelConfigCandidate) };
  });
  handle(
    IPC.invoke.modelConfigImportRun,
    async (selections: unknown) => {
      if (!host) throw new Error("host unavailable");
      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const items = Array.isArray(selections) ? selections : [];
      const existing = await host.call<{
        providers: Array<{
          id: string;
          baseUrl?: string | null;
          apiStyle?: string | null;
          vendorKey?: string | null;
          hasSecret?: boolean;
        }>;
      }>("providers.list", { includeDisabled: true });
      // Matching an import by endpoint alone collapses distinct credentials.
      // Resolve existing API keys in Electron main so same-endpoint profiles
      // remain independent without exposing secrets to the renderer.
      const known = await Promise.all(
        (existing.providers ?? []).map(async (provider) => {
          let secretValue: string | undefined;
          if (provider.hasSecret) {
            try {
              secretValue = (
                await host!.call<{ value?: string }>("providers.getSecret", {
                  id: provider.id,
                })
              ).value;
            } catch {
              // A provider may only have an OAuth credential, or its secret
              // backend may be temporarily unavailable. In either case,
              // failing closed here avoids collapsing a new profile.
            }
          }
          return { ...provider, secretValue };
        }),
      );
      let firstImported:
        | { id: string; defaultModelId?: string; models?: Array<{ id: string }> }
        | undefined;
      for (const selection of items) {
        const key = modelConfigSelectionKey(selection);
        const draft = key ? scannedModelConfigs.get(key) : undefined;
        if (!draft) {
          failed += 1;
          logger.app("provider", "warn", "model config import selection rejected", {
            data: { reason: "candidate was not returned by the latest scan" },
          });
          continue;
        }
        if (draftMatchesExisting(draft, known)) {
          skipped += 1;
          continue;
        }
        try {
          const created = await host.call<{
            provider: { id: string; defaultModelId?: string; models?: Array<{ id: string }> };
          }>("providers.create", providerCreateInputFromDraft(draft));
          imported += 1;
          known.push({
            ...draft,
            id: created.provider.id,
            secretValue: draft.secretValue,
          });
          firstImported ??= created.provider;
        } catch (e) {
          failed += 1;
          logger.app("provider", "warn", "model config import failed", {
            data: {
              source: draft.source,
              externalId: draft.externalId,
              name: draft.name,
              hasSecret: draft.hasSecret,
              error: String(e),
            },
          });
        }
      }
      if (firstImported) {
        try {
          const settings = await host.call<{ defaultProviderId?: string }>("settings.get");
          if (!settings?.defaultProviderId) {
            await host.call("settings.set", {
              defaultProviderId: firstImported.id,
              defaultModelId:
                firstImported.models?.[0]?.id ?? firstImported.defaultModelId,
            });
          }
        } catch (e) {
          logger.app("provider", "warn", "model config import default not set", {
            data: { error: String(e) },
          });
        }
      }
      logger.app("provider", "info", "model config import finished", {
        data: { imported, skipped, failed },
      });
      return { imported, skipped, failed };
    },
  );

}
