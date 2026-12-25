import { useTranslation } from "react-i18next";
import { useAppStore } from "../../../stores/app-store";
import { IconRefresh } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";

/**
 * The assistant turn's anchored rebuild entry, beside Copy/Fork/Regenerate.
 *
 * A single direct action: clicking it rebuilds the context through this
 * turn at once, with no mode choice and no confirmation step. The raw
 * transcript is never touched and the rebuild is undoable, so there is
 * nothing destructive to confirm. The anchor is the turn's last durable
 * message, inclusive: the projection covers the head through that message
 * and everything after it stays verbatim raw.
 */
export function MessageRebuildMenu({
  sessionId,
  anchorMessageId,
}: {
  /** The session whose context is rebuilt (the pane's session). */
  sessionId?: string;
  /** Durable id of this turn's last message; the inclusive rebuild end. */
  anchorMessageId: string;
}) {
  const { t } = useTranslation();
  const rebuildContext = useAppStore((s) => s.rebuildContext);
  const rebuildLabel = t("chat.rebuildContextHere");

  return (
    <span className="message-rebuild-menu">
      <TooltipButton
        type="button"
        className="copy-btn icon"
        tooltip={rebuildLabel}
        ariaLabel={rebuildLabel}
        onClick={() => void rebuildContext(sessionId, undefined, anchorMessageId)}
      >
        <IconRefresh size={13} />
      </TooltipButton>
    </span>
  );
}
