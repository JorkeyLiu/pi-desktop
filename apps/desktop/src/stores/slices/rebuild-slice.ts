import i18n from "i18next";
import type { AgentRebuildContextRequest } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import {
  canUndoContextRebuild,
  contextRebuildAvailability,
  type ContextOperation,
  pendingContextOperation,
} from "../../lib/context-rebuild";
import type { AppState } from "../app-state";
import type { StoreAccess } from "./types";

export type RebuildSliceDependencies = StoreAccess & {
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
};

/**
 * The rebuild request the renderer sends.
 *
 * Every manual rebuild is the single hybrid action, so the request sends no
 * projection mode at all: the runtime owns the projection. The shared
 * request's mode stays optional for older callers, but this slice never
 * writes one — a caller-supplied mode (the compatibility parameter below)
 * influences neither the request, the pending record, nor any status.
 */
type RebuildRequest = AgentRebuildContextRequest;

/**
 * Monotonic renderer request identity.
 *
 * A rebuild or its undo is accepted at the renderer and applied at the runtime's
 * next safe boundary, so a reply, a start, and an end can arrive interleaved
 * with another request for the same session. Every state write after an await
 * re-reads the pending entry and only proceeds when this identity still owns it.
 */
let nextRequestId = 0;

/** The localized copy one user-invoked context operation speaks. */
type OperationCopy = {
  unsupported: string;
  nothing: string;
  queued: string;
  rejected: string;
  failed: string;
};

const OPERATION_COPY: Record<ContextOperation, OperationCopy> = {
  rebuild: {
    unsupported: "contextRebuild.unsupported",
    nothing: "contextRebuild.nothingToRebuild",
    queued: "contextRebuild.queued",
    rejected: "contextRebuild.rejected",
    failed: "contextRebuild.failed",
  },
  undo: {
    unsupported: "contextRebuild.undoUnsupported",
    nothing: "contextRebuild.nothingToUndo",
    queued: "contextRebuild.undoQueued",
    rejected: "contextRebuild.undoRejected",
    failed: "contextRebuild.undoFailed",
  },
};

/**
 * Ask the runtime for one user-invoked context operation.
 *
 * A rebuild replaces this session's model context with a deterministic
 * projection of its task flow; its undo restores the context the rebuild
 * replaced — the latest real compaction, or the raw history when the session
 * never compacted. There is one manual rebuild: the hybrid action. The
 * renderer sends no mode and the queued record carries none; the runtime
 * owns the projection and reports it on the checkpoint it installs. Neither
 * reply reports success: `accepted` only says the request was queued, and
 * the pending record is cleared by the runtime's own event for that
 * operation's family. A running turn is not a
 * reason to refuse — the runtime applies the operation at its next safe
 * boundary — so the control stays usable while streaming, and a second request
 * for the same session is refused locally instead of reaching the host twice.
 */
export function createRebuildSlice({
  get,
  set,
  withoutRecordKey,
}: RebuildSliceDependencies): Pick<
  AppState,
  "rebuildContext" | "undoContextRebuild"
> {
  const request = async (
    operation: ContextOperation,
    options: { sessionId?: string; anchorMessageId?: string } = {},
  ) => {
    const state = get();
    const sessionId = options.sessionId ?? state.activeSessionId;
    const session = sessionId
      ? state.sessions.find((candidate) => candidate.id === sessionId)
      : undefined;
    const copy = OPERATION_COPY[operation];
    const availability = contextRebuildAvailability(
      session,
      sessionId,
      state.messages.length > 0,
    );
    if (availability === "unsupported" || !sessionId) {
      get().showToast(i18n.t(copy.unsupported), { variant: "warning" });
      return;
    }
    if (availability === "empty") {
      get().showToast(i18n.t(copy.nothing), { variant: "info" });
      return;
    }
    // One context operation at a time: while either is queued or applying the
    // panel's two controls are both disabled, and a direct store call is
    // refused here instead of reaching the host with a competing request.
    if (pendingContextOperation(state.pendingContextRebuilds, sessionId)) {
      get().showToast(i18n.t("contextRebuild.alreadyPending"), {
        variant: "info",
      });
      return;
    }
    // Undo needs a rebuild in force: the newest checkpoint since the latest real
    // compaction must be a rebuild. Anything else has nothing to restore.
    if (
      operation === "undo" &&
      !canUndoContextRebuild(state.sessionCompactions[sessionId])
    ) {
      get().showToast(i18n.t(copy.nothing), { variant: "info" });
      return;
    }

    const requestId = ++nextRequestId;
    set((current) => ({
      pendingContextRebuilds: {
        ...current.pendingContextRebuilds,
        [sessionId]: { requestId, operation, phase: "queued" },
      },
    }));

    const clearRequest = () =>
      set((current) => {
        const pending = current.pendingContextRebuilds[sessionId];
        if (pending?.requestId !== requestId) return current;
        return {
          pendingContextRebuilds: withoutRecordKey(
            current.pendingContextRebuilds,
            sessionId,
          ),
        };
      });

    try {
      const rebuildRequest: RebuildRequest = {
        sessionId,
        ...(operation === "rebuild" && options.anchorMessageId
          ? { anchorMessageId: options.anchorMessageId }
          : {}),
      };
      const reply =
        operation === "rebuild"
          ? await api.rebuildContext(rebuildRequest)
          : await api.undoContextRebuild({ sessionId });
      const pending = pendingContextOperation(
        get().pendingContextRebuilds,
        sessionId,
      );
      if (pending?.requestId !== requestId) return;
      // The reader moved to another conversation while the reply was in flight.
      // The host request stands, and its own events still install the
      // checkpoint, but this session's queued state belongs to a view that is
      // no longer open.
      if (get().activeSessionId !== sessionId) {
        clearRequest();
        return;
      }
      if (!reply.accepted) {
        clearRequest();
        get().showToast(i18n.t(copy.rejected), { variant: "warning" });
        return;
      }
      get().showToast(i18n.t(copy.queued), { variant: "info" });
    } catch (error) {
      clearRequest();
      get().showToast(
        error instanceof Error ? error.message : i18n.t(copy.failed),
        { variant: "error" },
      );
    }
  };

  return {
    // The middle parameter is the legacy caller-supplied mode. It stays in
    // the signature so existing callers (which pass `undefined` there) keep
    // compiling, but it is deliberately dropped: the hybrid action sends no
    // mode and no pending/status state may be derived from it.
    rebuildContext: (sessionId, _legacyMode, anchorMessageId) =>
      request("rebuild", { sessionId, anchorMessageId }),
    undoContextRebuild: () => request("undo"),
  };
}
