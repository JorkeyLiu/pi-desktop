import { useTranslation } from "react-i18next";
import type { ContextCompactionMark } from "@pi-desktop/shared";
import {
  contextRebuildMetric,
  contextRebuildMode,
  contextRebuildSavingsPercent,
  isTaskFlowCompaction,
} from "../../../lib/context-rebuild";

/**
 * The transcript trace of a task-flow rebuild. It is one centred static line,
 * like the ordinary compaction divider: the checkpoint is deterministic, so
 * there is no narrative to open and no counts to disclose. If the checkpoint
 * recorded a before/after estimate and the estimate improved, the line states
 * the rounded saving; older or malformed records keep the plain label rather
 * than inventing a number.
 *
 * A `message_flow` rebuild is the same line, named by the projection it
 * installed; the plain task-flow wording is unchanged for every checkpoint that
 * records no mode.
 */
export function ContextRebuildRow({ mark }: { mark: ContextCompactionMark }) {
  const { t } = useTranslation();
  const mode = contextRebuildMode(mark);
  const metric = contextRebuildMetric(mark);
  const savings = metric ? contextRebuildSavingsPercent(metric) : undefined;
  const label =
    mode === "message_flow"
      ? savings === undefined
        ? t("chat.contextRebuildMessageFlowRow")
        : t("chat.contextRebuildMessageFlowSavings", { percent: savings })
      : savings === undefined
        ? t("chat.contextRebuildRow")
        : t("chat.contextRebuildSavings", { percent: savings });
  return (
    <div
      className="transcript-rebuild-row"
      role="separator"
      data-checkpoint-id={mark.id}
      data-rebuild-mode={mode}
      data-estimate-savings={savings === undefined ? undefined : String(savings)}
    >
      <span className="transcript-rebuild-label">{label}</span>
    </div>
  );
}

/** Whether a mark is drawn by the rebuild row instead of the compaction row. */
export function isContextRebuildMark(mark: ContextCompactionMark): boolean {
  return isTaskFlowCompaction(mark);
}
