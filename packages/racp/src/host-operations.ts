import type { Principal, SessionSummary } from "@pi-desktop/agent-host";
import type {
  FsEntry,
  FsReadResult,
  ContextRebuildMode,
  PrimaryAgentId,
  RacpProjectSummary,
  WorkspaceDiff,
  WorkspaceToolExecute, WorkspaceToolAbort, WorkspaceToolResult, CommandShellOption, WorkspaceFilesRequest,
} from "@pi-desktop/shared";

/**
 * Everything the RACP server delegates to the Host besides the Agent Host
 * module: session catalog mutations, projects, workspace reads, terminals.
 * `pi-host` implements these on host-core and its filesystem; a test hands
 * the server fakes. The server itself never touches host-core RPC, a
 * filesystem, or a pty, so the boundary of security §7 holds by construction.
 */
export type SessionCreateInput = {
  title?: string;
  projectId?: string;
  /**
   * Primary Agent identity for the new session. A Host with no explicit value
   * applies its configured `defaultAgentId`, so every entrypoint opens the
   * same Agent persona the user selected as default.
   */
  agentId?: PrimaryAgentId;
  /** @deprecated Use `agentId`; legacy modes normalize onto the Agent identity. */
  mode?: "agent" | "plan" | "goal";
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  permissionMode?: "ask" | "accept-edits" | "auto";
};

export type SessionConfigureInput = {
  /**
   * Primary Agent identity to switch the session to. Absent keeps the session's
   * current identity: model, provider, thinking, and permission changes never
   * move a session off its custom Agent.
   */
  agentId?: PrimaryAgentId;
  /** @deprecated Use `agentId`; legacy modes normalize onto the Agent identity. */
  mode?: "agent" | "plan" | "goal";
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  permissionMode?: "ask" | "accept-edits" | "auto";
};

export interface RacpSessionCatalog {
  list(): Promise<SessionSummary[]>;
  create(input: SessionCreateInput, principal: Principal): Promise<SessionSummary>;
  configure(sessionId: string, input: SessionConfigureInput): Promise<SessionSummary>;
  fork(sessionId: string, input: { title?: string; throughMessageId?: string }): Promise<SessionSummary>;
  rename(sessionId: string, title: string): Promise<void>;
  /** Apply the Host's first-prompt fallback title; false when it was refused. */
  deriveTitle(sessionId: string, title: string): Promise<boolean>;
  delete(sessionId: string): Promise<void>;
  compact(sessionId: string): Promise<{ accepted: boolean }>;
  /**
   * Queue a task-context rebuild for an idle or active session, installing the
   * projection `mode` names — `task_flow` when the client asks for none. The
   * Host's runtime installs the checkpoint at a safe boundary, so `accepted`
   * reports admission only. Optional: a Host that does not implement the queue
   * omits it and the operation answers `CAPABILITY_UNAVAILABLE`.
   *
   * `anchorMessageId`, when present, names the last message projected
   * (inclusive); messages after it stay raw behind the checkpoint.
   */
  rebuildContext?(sessionId: string, mode?: ContextRebuildMode, anchorMessageId?: string): Promise<{ accepted: boolean }>;
  /**
   * Undo the newest installed task-context rebuild. The Host restores the
   * projection the rebuild replaced, one rebuild at a time; `accepted` reports
   * admission only. Optional for the same reason as `rebuildContext`.
   */
  undoContextRebuild?(sessionId: string): Promise<{ accepted: boolean }>;
}

export type ProjectBrowseEntry = { name: string; path: string };

export interface RacpProjectCatalog {
  list(): Promise<RacpProjectSummary[]>;
  /** Canonicalize and validate a Host directory, register it, return its id. */
  register(path: string): Promise<RacpProjectSummary & { path: string }>;
  /** Directories under `path` (or the user's home when omitted), bounded. */
  browse(path?: string): Promise<{ path: string; parent?: string; entries: ProjectBrowseEntry[] }>;
}

export interface RacpWorkspaceAccess {
  list(sessionId: string, path: string): Promise<{ entries: FsEntry[] }>;
  read(sessionId: string, path: string): Promise<FsReadResult>;
  diff(sessionId: string): Promise<WorkspaceDiff>;
}

export type TerminalOpenResult = {
  terminalId: string;
  /** Bounded replay ring, base64 (spec §6.2). */
  replay: string;
  cols: number;
  rows: number;
};

export interface RacpTerminalAccess {
  open(
    sessionId: string,
    options: { cols: number; rows: number },
    sink: { output: (data: string) => void; exit: (code: number | null) => void },
  ): Promise<TerminalOpenResult>;
  input(terminalId: string, data: string): Promise<void>;
  resize(terminalId: string, cols: number, rows: number): Promise<void>;
  close(terminalId: string): Promise<void>;
  /** Re-attach a subscriber after a reconnect; returns the replay ring. */
  attach(terminalId: string, sink: { output: (data: string) => void; exit: (code: number | null) => void }): Promise<TerminalOpenResult | null>;
  detach(terminalId: string): void;
}

export type RacpHostOperations = {
  sessions: RacpSessionCatalog;
  projects: RacpProjectCatalog;
  workspace: RacpWorkspaceAccess;
  terminal?: RacpTerminalAccess;
  workspaceFiles?: { read(input: WorkspaceFilesRequest): Promise<unknown> };
  workspaceTools?: {
    execute(input: WorkspaceToolExecute, owner: { deviceId: string; connectionId: string }): Promise<WorkspaceToolResult>;
    abort(input: WorkspaceToolAbort, owner: { deviceId: string; connectionId: string }): Promise<void>;
    shell(): Promise<CommandShellOption>;
    disconnect(connectionId: string): Promise<void>;
  };
  /** Owner-only: revoke a paired device (spec `session/revoke`). */
  revokeDevice?: (deviceId: string) => Promise<boolean>;
};
