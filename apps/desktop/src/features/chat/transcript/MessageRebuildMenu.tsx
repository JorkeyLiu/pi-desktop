import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ContextRebuildMode } from "../../../lib/context-rebuild";
import { useAppStore } from "../../../stores/app-store";
import { IconRefresh } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { onMenuKeyDown } from "./menu-keyboard";

/**
 * The assistant turn's anchored rebuild entry, beside Copy/Fork/Regenerate.
 *
 * The menu offers the same two projection modes as the context inspector's
 * mode control, under the same labels and hints. Unlike the user row's delete
 * menu — which asks for confirmation before anything is removed — selecting a
 * mode rebuilds at once: the raw transcript is never touched and the rebuild
 * is undoable, so there is nothing destructive to confirm. The anchor is the
 * turn's last durable message, inclusive: the projection covers the head
 * through that message and everything after it stays verbatim raw.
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
  const [menuOpen, setMenuOpen] = useState(false);
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const menuId = `message-rebuild-menu-${rawId}`;
  const rebuildLabel = t("chat.rebuildContextHere");

  const modes: { mode: ContextRebuildMode; label: string; hint: string }[] = [
    {
      mode: "task_flow",
      label: t("chat.contextRebuildModeTaskFlow"),
      hint: t("chat.contextRebuildModeTaskFlowHint"),
    },
    {
      mode: "message_flow",
      label: t("chat.contextRebuildModeMessageFlow"),
      hint: t("chat.contextRebuildModeMessageFlowHint"),
    },
  ];

  return (
    <span className="message-rebuild-menu">
      <AnchoredMenu
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        className="message-rebuild-menu-anchor"
        menuClassName="context-menu message-rebuild-menu-popover"
        menuId={menuId}
        label={rebuildLabel}
        role="menu"
        align="end"
        initialFocus="selected"
        onMenuKeyDown={onMenuKeyDown}
        trigger={(ref) => (
          <TooltipButton
            ref={ref}
            type="button"
            className="copy-btn icon"
            tooltip={rebuildLabel}
            ariaLabel={rebuildLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            onClick={() => setMenuOpen((open) => !open)}
          >
            <IconRefresh size={13} />
          </TooltipButton>
        )}
      >
        {modes.map(({ mode, label, hint }) => (
          <button
            key={mode}
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => {
              setMenuOpen(false);
              void rebuildContext(sessionId, mode, anchorMessageId);
            }}
          >
            <span className="context-menu-label">{label}</span>
            <span className="context-menu-hint">{hint}</span>
          </button>
        ))}
      </AnchoredMenu>
    </span>
  );
}
