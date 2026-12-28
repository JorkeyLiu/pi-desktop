import { useTranslation } from "react-i18next";
import { useCopy } from "../../../components/Markdown";
import { IconCheck, IconCopy } from "../../../components/icons";
import { TooltipButton, cx } from "../../../components/ui";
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
