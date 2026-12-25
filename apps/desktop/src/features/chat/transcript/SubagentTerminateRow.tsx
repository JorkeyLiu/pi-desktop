import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { toolResultPayload } from "../../../lib/tool-presentation";

/**
 * Historical rows only: explicit termination is no longer offered, but a
 * persisted `SubagentTerminate` result stays readable here. The runtime owned
 * the name (`SUBAGENT_TERMINATE_TOOL_NAME`); the renderer only reads the
 * persisted result, so the string is duplicated here rather than crossing the
 * process boundary for it.
 */
const TERMINATE_TOOL_NAME = "SubagentTerminate";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Whether one tool row is a subagent's recorded termination.
 *
 * Only a *persisted termination* qualifies: the runtime records
 * `details.terminated: true` only when the terminate call was the sole call
 * of its turn and so actually ended the run. A call that is still preparing,
 * executing, was refused, or shared its turn with sibling calls (the runtime
 * records `terminated: false` there and the run continues) therefore stays
 * the ordinary tool row with its own lifecycle status; nothing about the
 * outcome is inferred from the call alone.
 */
export function isSubagentTerminated(message: UiMessage): boolean {
  if (message.role !== "tool" || message.toolName !== TERMINATE_TOOL_NAME) return false;
  if (message.isError || message.toolStatus !== "success") return false;
  const details = record(toolResultPayload(message));
  return details?.terminated === true;
}

/**
 * A delegate's explicit termination, drawn as one static, directly readable
 * line in the checkpoint divider's centred muted pattern — not an ordinary
 * tool row. There is nothing to expand: the call carries no arguments worth
 * showing and its result text is the runtime's confirmation sentence, so
 * neither the raw arguments nor a generic icon-plus-summary disclosure is
 * rendered. The single line states the outcome itself.
 */
export function SubagentTerminateRow({ message }: { message: UiMessage }) {
  const { t } = useTranslation();
  if (!isSubagentTerminated(message)) return null;
  const label = t("chat.subagentTerminated");
  return (
    <div
      className="transcript-terminate-row"
      role="status"
      aria-label={label}
      data-message-id={message.id}
      data-tool-name={message.toolName ?? ""}
    >
      <span className="transcript-terminate-label">{label}</span>
    </div>
  );
}
