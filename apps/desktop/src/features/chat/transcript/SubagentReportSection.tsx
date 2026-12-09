import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { Markdown } from "../../../components/Markdown";
import { toolResultPayload } from "../../../lib/tool-presentation";

/**
 * The delegate-visible tool a subagent ends its run through.
 *
 * The runtime owns the name (`SUBAGENT_REPORT_TOOL_NAME`); the renderer only
 * reads the persisted row, so the string is duplicated here rather than
 * crossing the process boundary for it.
 */
const REPORT_TOOL_NAME = "SubmitReport";

/**
 * One report row, either still being written or terminal.
 *
 * `draft` is the live submission: the call exists and its `report` argument is
 * readable, but no accepted result has landed yet. `accepted` is the validated
 * final report, whose argument is the final authority. The two share one
 * rendering so accepting a draft changes state, not layout.
 */
export type SubagentReportView = {
  state: "draft" | "accepted";
  /** The report text as currently known; the accepted body wins once final. */
  report: string;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The report text one row carries.
 *
 * The call's own free-form `report` argument is authoritative; while the
 * arguments are still being written the shared projection carries the same
 * cumulative Markdown in the preparing row's `reportPreview`. Either may be
 * absent, so the first present string wins.
 */
function reportText(message: UiMessage): string {
  const submitted = record(message.toolArgs);
  const fromArgs = typeof submitted?.report === "string" ? submitted.report : "";
  if (fromArgs) return fromArgs;
  return typeof message.reportPreview === "string" ? message.reportPreview : "";
}

/**
 * The report one tool row carries, or null when it is not one.
 *
 * A row is a report only when it is the submission tool and its `report`
 * argument — or, while the arguments stream, its cumulative `reportPreview`
 * — has real text:
 *
 * - `accepted` requires the runtime's persisted acceptance
 *   (`details.accepted: true`) on a successful, non-error result. That body is
 *   final.
 * - `draft` requires a live streaming row that is still preparing or running
 *   and has not errored. It exists so the report can stream progressively as
 *   the argument is written; it is never treated as delivered.
 *
 * A rejected, cancelled, denied, or settled-without-acceptance call therefore
 * falls back to the ordinary tool row and its own lifecycle. A reopened
 * transcript has no streaming status, so it only ever shows the final state.
 *
 * The submitted text never reaches the result - `details` carries only
 * acceptance - so the body reads the call's own free-form `report` argument,
 * or the preparing row's cumulative preview of it.
 */
export function subagentReport(message: UiMessage): SubagentReportView | null {
  if (message.role !== "tool" || message.toolName !== REPORT_TOOL_NAME) return null;
  const report = reportText(message);
  if (!report.trim()) return null;
  if (message.isError) return null;
  if (message.toolStatus === "success") {
    const details = record(toolResultPayload(message));
    return details?.accepted === true ? { state: "accepted", report } : null;
  }
  const live = message.status === "streaming";
  const active = message.toolStatus === "preparing" || message.toolStatus === "running";
  return live && active ? { state: "draft", report } : null;
}

/**
 * One report in a delegate's transcript.
 *
 * It is not an ordinary assistant message or a tool invocation: it is the
 * run's deliverable, so it draws as a dedicated, always-expanded section at its
 * own transcript position - a quiet localized title over the report's own
 * Markdown. There is no disclosure, status badge, summary, icon, or
 * acknowledgement text; the section never collapses, and the report body is
 * the only rendering of the submitted text.
 *
 * While the submission is still being written the same section streams its
 * body with a dashed border and `aria-busy`, then settles into the accepted
 * frame in place. Only an accepted result drops the busy state.
 */
export function SubagentReportSection({ message }: { message: UiMessage }) {
  const { t } = useTranslation();
  const titleId = useId();
  const view = subagentReport(message);
  if (!view) return null;
  const draft = view.state === "draft";
  return (
    <section
      className="subagent-report"
      aria-labelledby={titleId}
      aria-busy={draft ? true : undefined}
      data-message-id={message.id}
      data-subagent-report={view.state}
    >
      <h3 className="subagent-report-title" id={titleId}>
        {t("chat.subagentReportTitle")}
      </h3>
      <div className="subagent-report-body prose-chat selectable">
        <Markdown source={view.report} />
      </div>
    </section>
  );
}
