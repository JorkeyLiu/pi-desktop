import i18n from "i18next";
import { api } from "../../lib/api";
import {
  contextRebuildAvailability,
  pendingContextRebuild,
} from "../../lib/context-rebuild";
import type { AppState } from "../app-state";
import type { StoreAccess } from "./types";

export type RebuildSliceDependencies = StoreAccess & {
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
};

/**
 * Monotonic renderer request identity.
 *
 * A rebuild is accepted at the renderer and applied at the runtime's next safe
 * boundary, so a reply, a start, and an end can arrive interleaved with another
 * request for the same session. Every state write after an await re-reads the
 * pending entry and only proceeds when this identity still owns it.
 */
let nextRequestId = 0;

/**
 * Ask the runtime to rebuild this session's context deterministically.
 *
 * The reply only says the request was accepted and queued: success is never
 * reported from it, and the pending state is cleared only by the runtime's own
 * `task_flow` compaction events. A running turn is not a reason to refuse —
 * the runtime applies the rebuild at its next safe boundary — so the control
 * stays usable while streaming, and a second request for the same session is
 * refused locally instead of reaching the host twice.
 */
export function createRebuildSlice({
  get,
  set,
  withoutRecordKey,
}: RebuildSliceDependencies): Pick<AppState, "rebuildContext"> {
  return {
    rebuildContext: async () => {
      const state = get();
      const sessionId = state.activeSessionId;
      const session = sessionId
        ? state.sessions.find((candidate) => candidate.id === sessionId)
        : undefined;
      const availability = contextRebuildAvailability(
        session,
        sessionId,
        state.messages.length > 0,
      );
      if (availability === "unsupported" || !sessionId) {
        get().showToast(i18n.t("contextRebuild.unsupported"), {
          variant: "warning",
        });
        return;
      }
      if (availability === "empty") {
        get().showToast(i18n.t("contextRebuild.nothingToRebuild"), {
          variant: "info",
        });
        return;
      }
      if (pendingContextRebuild(state.pendingContextRebuilds, sessionId)) {
        get().showToast(i18n.t("contextRebuild.alreadyPending"), {
          variant: "info",
        });
        return;
      }

      const requestId = ++nextRequestId;
      set((current) => ({
        pendingContextRebuilds: {
          ...current.pendingContextRebuilds,
          [sessionId]: { requestId, phase: "queued" },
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
        const reply = await api.rebuildContext({ sessionId });
        const pending = pendingContextRebuild(get().pendingContextRebuilds, sessionId);
        if (pending?.requestId !== requestId) return;
        // The reader moved to another conversation while the reply was in
        // flight. The host request stands, and its own events still install
        // the checkpoint, but this session's queued state belongs to a view
        // that is no longer open.
        if (get().activeSessionId !== sessionId) {
          clearRequest();
          return;
        }
        if (!reply.accepted) {
          clearRequest();
          get().showToast(i18n.t("contextRebuild.rejected"), {
            variant: "warning",
          });
          return;
        }
        get().showToast(i18n.t("contextRebuild.queued"), { variant: "info" });
      } catch (error) {
        clearRequest();
        get().showToast(
          error instanceof Error ? error.message : i18n.t("contextRebuild.failed"),
          { variant: "error" },
        );
      }
    },
  };
}
