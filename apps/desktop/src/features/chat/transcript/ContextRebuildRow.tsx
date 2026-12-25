import { useTranslation } from "react-i18next";
import type { ContextCompactionMark } from "@pi-desktop/shared";
import {
  checkpointRebuildMode,
  contextRebuildMetric,
  contextRebuildSavingsPercent,
  isTaskFlowCompaction,
} from "../../../lib/context-rebuild";

/**
 * The transcript trace of a manual context rebuild. It is one centred static
 * line, like the ordinary compaction divider: the checkpoint is deterministic,
 * so there is no narrative to open and no counts to disclose. If the checkpoint
 * recorded a before/after estimate and the estimate improved, the line states
 * the rounded saving; older or malformed records keep the plain label rather
 * than inventing a number.
 *
 * Legacy checkpoints keep the label of the projection they recorded:
 * `message_flow` names the message flow, and a checkpoint that recorded no
 * mode is the original task-flow rebuild. New hybrid checkpoints are the
 * plain generic rebuild line — no mode segment and no savings claim — never
 * a false legacy projection read back through a default.
 */
export function ContextRebuildRow({ mark }: { mark: ContextCompactionMark }) {
  const { t } = useTranslation();
  // Read the recorded projection structurally (including hybrid) instead of
  // the legacy normalizer, which would default an absent or hybrid mode to
  // `task_flow`. Absent still means the pre-choice task-flow rebuild.
  const mode = checkpointRebuildMode(mark) ?? "task_flow";
  const metric = contextRebuildMetric(mark);
  const savings = metric ? contextRebuildSavingsPercent(metric) : undefined;
  const label =
    mode === "message_flow"
      ? savings === undefined
        ? t("chat.contextRebuildMessageFlowRow")
        : t("chat.contextRebuildMessageFlowSavings", { percent: savings })
      : mode === "hybrid"
        ? t("chat.contextRebuildRow")
        : savings === undefined
          ? t("chat.contextRebuildRow")
          : t("chat.contextRebuildSavings", { percent: savings });
  return (
    <div
      className="transcript-rebuild-row"
      role="separator"
      data-checkpoint-id={mark.id}
      data-rebuild-mode={mode}
      data-estimate-savings={
        mode === "hybrid" || savings === undefined ? undefined : String(savings)
      }
    >
      <span className="transcript-rebuild-label">{label}</span>
    </div>
  );
}

/** Whether a mark is drawn by the rebuild row instead of the compaction row. */
export function isContextRebuildMark(mark: ContextCompactionMark): boolean {
  return isTaskFlowCompaction(mark);
}
