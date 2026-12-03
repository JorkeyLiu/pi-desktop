import type {
  AgentPromptAttachment,
  AppError,
  PlanProposal,
  ProjectWorkspace,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import { isRenderableAttachment } from "@pi-desktop/shared";
import type { ComposerDraftSnapshot } from "../../lib/composer-smart-stop";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import {
  sessionIsArchived,
  sessionIsPinned,
  type ProjectMeta,
  type SessionMeta,
} from "../../lib/sidebar-preferences";
import { preferredFileWorkPanelTab } from "../../lib/work-panel-tabs";
import type { AppState } from "../app-state";

export function promptAttachmentsFromDraft(
  references: ComposerDraftSnapshot["fileReferences"],
): AgentPromptAttachment[] {
  return references.flatMap((reference) => {
    // A session link is prompt text: main resolves it into a conversation
    // reference, and it never travels as a structured attachment.
    if (reference.kind === "session") return [];
    const kind =
      reference.kind ??
      (/\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i.test(reference.path)
        ? "image"
        : "file");
    // Inline chips use tokens for both files and images. Ordinary file chips
    // already serialize to @path text (the model can Read them); only image
    // chips need the structured transport for vision/fallback handling.
    if (reference.token && kind !== "image") return [];
    return [
      {
        path: reference.path,
        name: reference.name,
        kind,
        ...(reference.mimeType ? { mimeType: reference.mimeType } : {}),
      },
    ];
  });
}

export function promptAttachmentsFromMessage(
  attachments: UiMessage["attachments"],
): AgentPromptAttachment[] {
  // A session reference is not a renderer-resolvable attachment: its link text
  // is still in the message, so main re-resolves it on the next send.
  return (attachments ?? [])
    .filter(isRenderableAttachment)
    .map((attachment) => ({
      path: attachment.ref,
      name: attachment.name,
      kind: attachment.kind,
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      ...(attachment.size !== undefined ? { size: attachment.size } : {}),
      // The stored row keeps the `@path` text of the user's own position; a
      // resend names the same text while `ref` stays the stored blob, so main
      // can only place the image when that placement travels with it.
      ...(attachment.inlinePath ? { inlinePath: attachment.inlinePath } : {}),
    }));
}

export function withoutRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

export function viewingSessionIdForPrompt(
  state: Pick<AppState, "page" | "activeSessionId">,
  sessionId: string,
): string | null {
  return state.page === "chat" && state.activeSessionId === sessionId
    ? sessionId
    : null;
}

export function messageErrorFromUnknown(error: unknown): AppError {
  const value = error as {
    code?: string;
    message?: string;
    retriable?: boolean;
  };
  return {
    code: value?.code || "INTERNAL",
    message:
      error instanceof Error
        ? error.message
        : typeof value?.message === "string"
          ? value.message
          : String(error),
    retriable: value?.retriable === true,
  };
}

export function assistantErrorMessage(error: AppError): UiMessage {
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    content: "",
    createdAt: new Date().toISOString(),
    status: "error",
    isError: true,
    error,
  };
}


export function openPlanArtifact(
  proposal: PlanProposal,
  openWorkPanelTabForSession: AppState["openWorkPanelTabForSession"],
  pluginViews: AppState["pluginViews"],
) {
  const relativePath = proposal.artifact?.relativePath;
  if (!relativePath) return;
  openWorkPanelTabForSession(
    proposal.sessionId,
    preferredFileWorkPanelTab(relativePath, pluginViews),
  );
}

/**
 * Plain-data equality for one session row and its decorated predecessor.
 *
 * Session payloads are JSON values (nested capabilities, worktree summaries,
 * arrays). Comparing them structurally is what lets an unchanged refresh keep
 * the previous row object, so the sidebar and every consumer of the list can
 * skip work a new object would force.
 */
function sameSessionValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((entry, index) => sameSessionValue(entry, right[index]));
  }
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  const leftValues = left as Record<string, unknown>;
  const rightValues = right as Record<string, unknown>;
  const keys = Object.keys(leftValues);
  if (keys.length !== Object.keys(rightValues).length) return false;
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(rightValues, key) &&
      sameSessionValue(leftValues[key], rightValues[key]),
  );
}

/**
 * Copy sidebar preferences onto session rows as a reconciliation.
 *
 * `previous` is the list this publication replaces. A row whose semantic
 * values did not change keeps its published object, and a list whose rows all
 * kept their place returns the very same array: an unchanged host payload
 * still publishes (the refresh remains visible to the store), but consumers
 * that select rows or the list see stable references.
 */
export function decorateSessions(
  sessions: SessionSummary[],
  meta: Record<string, SessionMeta>,
  previous?: SessionSummary[],
): SessionSummary[] {
  const priorById = new Map<string, SessionSummary>();
  for (const session of previous ?? []) {
    if (!priorById.has(session.id)) priorById.set(session.id, session);
  }
  let unchanged = previous !== undefined && previous.length === sessions.length;
  const next = sessions.map((session, index) => {
    const decorated = {
      ...session,
      pinned: sessionIsPinned(session.id, meta),
      archived: sessionIsArchived(session.id, meta),
    };
    const prior = priorById.get(session.id);
    if (!prior || !sameSessionValue(decorated, prior)) {
      unchanged = false;
      return decorated;
    }
    // Reusing a row is only safe when it keeps its published position: a
    // reordered list must publish the new order, not the old array.
    if (previous?.[index] !== prior) unchanged = false;
    return prior;
  });
  return unchanged && previous ? previous : next;
}

/**
 * Record a project the user reached, whatever the route: a retained path keeps
 * its position and a path the sidebar has never held is appended as the newest
 * tab. The retained-tab order is the user's own registration history, so
 * opening, selecting, or restoring an existing project never rewrites it — only
 * a project that was not there yet takes a new place.
 */
export function retainProjectPath(paths: string[], rawPath: string): string[] {
  const key = normalizeProjectPath(rawPath);
  if (!key) return paths;
  const known = paths.some((path) => normalizeProjectPath(path) === key);
  return known ? paths : [...paths, rawPath];
}

export function removeProjectPath(paths: string[], rawPath: string): string[] {
  const key = normalizeProjectPath(rawPath);
  return key
    ? paths.filter((path) => normalizeProjectPath(path) !== key)
    : paths;
}

export function upsertWorkspace(
  projects: ProjectWorkspace[],
  workspace: ProjectWorkspace,
): ProjectWorkspace[] {
  const key = normalizeProjectPath(workspace.path);
  if (!key) return projects;
  const index = projects.findIndex((item) => normalizeProjectPath(item.path) === key);
  if (index < 0) return [...projects, workspace];
  const next = projects.slice();
  next[index] = { ...next[index], ...workspace };
  return next;
}

export function withProjectDisplayName(
  workspace: ProjectWorkspace,
  projectMeta: Record<string, ProjectMeta>,
): ProjectWorkspace {
  const key = normalizeProjectPath(workspace.path);
  const name = key ? projectMeta[key]?.name : undefined;
  return name ? { ...workspace, name } : workspace;
}

export function preferencesFromState(state: Pick<
  AppState,
  | "sessionMeta"
  | "projectMeta"
  | "lastPrimaryAgentId"
  | "projectSort"
  | "sessionView"
  | "openProjectPaths"
>) {
  return {
    sessionMeta: state.sessionMeta,
    lastPrimaryAgentId: state.lastPrimaryAgentId,
    projectMeta: state.projectMeta,
    projectSort: state.projectSort,
    sessionView: state.sessionView,
    openProjectPaths: state.openProjectPaths,
  };
}

/** Append a freshly installed checkpoint, or replace a retried one by id. */
export function withCompactionMark(
  marks: AppState["sessionCompactions"][string] | undefined,
  mark: AppState["sessionCompactions"][string][number],
): AppState["sessionCompactions"][string] {
  const existing = marks?.find((m) => m.id === mark.id);
  const merged = { ...mark, summary: mark.summary ?? existing?.summary };
  return [...(marks ?? []).filter((m) => m.id !== mark.id), merged];
}
