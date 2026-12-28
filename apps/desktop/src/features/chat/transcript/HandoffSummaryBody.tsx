import { useTranslation } from "react-i18next";
import { useCopy } from "../../../components/Markdown";
import { IconCheck, IconCopy } from "../../../components/icons";
import { TooltipButton, cx } from "../../../components/ui";
import type { HandoffMetadataView } from "../../../lib/handoff-visibility";
import { formatToolDuration } from "../../../lib/tool-display";
import { formatCompactTokens } from "../../../lib/subagent-ui-metrics";
import { HandoffSummaryMarkdown } from "./HandoffSummaryMarkdown";

/**
 * The expanded body of a handoff checkpoint row: the standard section head
 * (labelled by what the box holds, with a copy control handing over the
 * whole text verbatim) over the restricted-Markdown rendering of the
 * summary. Used by main handoff rows (lazily fetched text) and by child
 * runtime checkpoint rows (durable summary text); the legacy child body
 * stays plain text in `SubagentHandoffCheckpoint`.
 */
export function HandoffSummaryBody({ text }: { text: string }) {
  const { t } = useTranslation();
  const { copied, copy: run } = useCopy();
  const label = t("chat.subagentHandoffCheckpointBody");
  return (
    <>
      <div className="tool-row-section-head">
        <span>{label}</span>
        <TooltipButton
          className={cx("tool-row-copy", copied && "copied")}
          tooltip={copied ? t("chat.copied") : t("chat.copy")}
          ariaLabel={`${t("chat.copy")} ${label}`}
          data-testid="handoff-summary-copy"
          onClick={() => run(text)}
        >
          {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
        </TooltipButton>
      </div>
      <div className="transcript-handoff-prose selectable" data-testid="handoff-summary-body">
        <HandoffSummaryMarkdown text={text} />
      </div>
    </>
  );
}

/**
 * The labelled metadata one expanded handoff checkpoint states about the
 * generation that produced it: elapsed generation time, real send count,
 * before/after context usage with its approximate reduction, and the frozen
 * trigger snapshot — each only when the durable record actually carries it.
 * Shared by the main and delegate checkpoint rows so both state the same
 * facts the same way; an empty view renders nothing.
 */
export function HandoffMetadataList({ metadata }: { metadata: HandoffMetadataView }) {
  const { t, i18n } = useTranslation();
  const rows: { field: string; text: string }[] = [];
  if (metadata.durationMs !== undefined) {
    rows.push({
      field: "duration",
      text: t("chat.handoffMetadataDuration", {
        value: formatToolDuration(metadata.durationMs / 1000),
      }),
    });
  }
  if (metadata.attempts !== undefined && metadata.maxAttempts !== undefined) {
    rows.push({
      field: "attempts",
      text: t("chat.handoffMetadataAttempts", {
        attempt: metadata.attempts,
        maxAttempts: metadata.maxAttempts,
      }),
    });
  }
  if (metadata.beforeTokens !== undefined && metadata.afterTokens !== undefined) {
    rows.push({
      field: "usage",
      text: t("chat.handoffMetadataUsage", {
        before: formatCompactTokens(metadata.beforeTokens, i18n.language),
        after: formatCompactTokens(metadata.afterTokens, i18n.language),
      }),
    });
  } else if (metadata.beforeTokens !== undefined) {
    rows.push({
      field: "usage",
      text: t("chat.handoffMetadataUsageBefore", {
        before: formatCompactTokens(metadata.beforeTokens, i18n.language),
      }),
    });
  }
  if (metadata.savingsPercent !== undefined) {
    rows.push({
      field: "savings",
      text: t("chat.handoffMetadataSavings", { percent: metadata.savingsPercent }),
    });
  }
  if (metadata.thresholdTokens !== undefined) {
    rows.push({
      field: "threshold",
      text: t("chat.handoffActivityThreshold", {
        value: formatCompactTokens(metadata.thresholdTokens, i18n.language),
      }),
    });
  }
  if (metadata.estimatedContextTokens !== undefined) {
    rows.push({
      field: "estimated",
      text: t("chat.handoffActivityEstimatedContext", {
        value: formatCompactTokens(metadata.estimatedContextTokens, i18n.language),
      }),
    });
  }
  if (metadata.latestMeasuredContextTokens !== undefined) {
    rows.push({
      field: "latestMeasured",
      text: t("chat.handoffActivityLatestMeasured", {
        value: formatCompactTokens(metadata.latestMeasuredContextTokens, i18n.language),
      }),
    });
  }
  if (rows.length === 0) return null;
  return (
    <div className="handoff-metadata-list" data-testid="handoff-metadata">
      {rows.map((row) => (
        <div
          key={row.field}
          className="handoff-metadata-row"
          data-handoff-metadata-field={row.field}
        >
          {row.text}
        </div>
      ))}
    </div>
  );
}
