import { useTranslation } from "react-i18next";
import type { ContextCompactionMark } from "@pi-desktop/shared";
import {
  contextRebuildMetric,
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
 */
export function ContextRebuildRow({
  mark,
}: {
  mark: ContextCompactionMark;
}) {
  const { t } = useTranslation();
  const metric = contextRebuildMetric(mark);
  const savings = metric ? contextRebuildSavingsPercent(metric) : undefined;
  const label =
    savings === undefined
      ? t("chat.contextRebuildRow")
      : t("chat.contextRebuildSavings", { percent: savings });
  return (
    <div
      className="transcript-rebuild-row"
      role="separator"
      data-checkpoint-id={mark.id}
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
