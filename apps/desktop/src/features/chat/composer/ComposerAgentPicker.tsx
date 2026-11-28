import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import type {
  PrimaryAgentDefinition,
  PrimaryAgentScope,
  SessionThinkingLevel,
} from "@pi-desktop/shared";
import { BUILTIN_PRIMARY_AGENT_ID } from "@pi-desktop/shared";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { TooltipButton } from "../../../components/ui";
import { IconCheck, IconChevronDown, IconUser } from "../../../components/icons";

export type ComposerAgentPickerProps = {
  t: TFunction;
  agentId: string;
  projectPath?: string;
  controlsBlocked: boolean;
  providerId?: string;
  modelId?: string;
  thinkingLevel: SessionThinkingLevel;
  configureActiveSession: (configuration: {
    agentId: string;
    providerId?: string;
    modelId?: string;
    thinkingLevel: SessionThinkingLevel;
  }) => Promise<unknown>;
  showToast: (message: string, options?: { variant?: "info" | "error" | "success" }) => void;
  onCloseOtherMenus: () => void;
};

function scopeBadgeKey(scope: PrimaryAgentScope): string {
  if (scope === "global") return "primaryAgent.scopeGlobal";
  if (scope === "project") return "primaryAgent.scopeProject";
  return "primaryAgent.scopeBuiltin";
}

function agentLabel(agent: PrimaryAgentDefinition): string {
  return agent.name?.trim() || agent.id;
}

/**
 * Primary Agent selector for the composer toolbar. A primary Agent is only
 * a user-owned Markdown persona prompt — selecting one never changes the
 * model, permission mode, tools, MCP, or subagent configuration.
 */
export function ComposerAgentPicker({
  t,
  agentId,
  projectPath,
  controlsBlocked,
  providerId,
  modelId,
  thinkingLevel,
  configureActiveSession,
  showToast,
  onCloseOtherMenus,
}: ComposerAgentPickerProps) {
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<PrimaryAgentDefinition[] | null>(null);
  const [loading, setLoading] = useState(false);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    api
      .primaryAgentCatalog(projectPath ? { projectPath } : {})
      .then((catalog) => {
        if (cancelled) return;
        setAgents(catalog.agents);
      })
      .catch((error) => {
        if (cancelled) return;
        showToast(error instanceof Error ? error.message : String(error), {
          variant: "error",
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectPath, showToast]);

  const selected = agents?.find((agent) => agent.id === agentId);
  const chipLabel = selected
    ? agentLabel(selected)
    : agentId === BUILTIN_PRIMARY_AGENT_ID || !agentId
      ? t("primaryAgent.builtinName")
      : agentId;

  const select = async (next: PrimaryAgentDefinition) => {
    if (next.id === agentId) {
      setOpen(false);
      return;
    }
    setOpen(false);
    try {
      await configureActiveSession({
        agentId: next.id,
        providerId,
        modelId,
        thinkingLevel,
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    }
  };

  return (
    <AnchoredMenu
      className="composer-agent"
      open={open}
      onClose={() => setOpen(false)}
      menuClassName="composer-agent-menu"
      label={t("primaryAgent.select")}
      role="menu"
      align="start"
      side="top"
      trigger={(ref) => (
        <TooltipButton
          ref={ref}
          type="button"
          className={`icon-btn mode-chip composer-agent-chip ${open ? "active" : ""}`}
          tooltip={t("primaryAgent.select")}
          ariaLabel={`${t("primaryAgent.select")}: ${chipLabel}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={controlsBlocked}
          onClick={() => {
            onCloseOtherMenus();
            setAgents(null);
            setOpen((value) => !value);
          }}
        >
          <IconUser size={14} aria-hidden="true" />
          <span className="composer-mode-chip-label text-sm">{chipLabel}</span>
          <IconChevronDown size={12} />
        </TooltipButton>
      )}
    >
      {loading || agents === null ? (
        <div className="composer-agent-status" role="status">
          {t("common.loading")}
        </div>
      ) : (
        agents.map((agent) => (
          <button
            key={`${agent.scope}:${agent.id}`}
            type="button"
            role="menuitemradio"
            aria-checked={agent.id === agentId}
            disabled={controlsBlocked}
            className={`composer-plus-item ${agent.id === agentId ? "active" : ""}`}
            title={agent.description || undefined}
            onClick={() => void select(agent)}
          >
            <span className="flex-1 text-left">
              <span className="composer-agent-name">{agentLabel(agent)}</span>
              {agent.description ? (
                <span className="composer-agent-description">{agent.description}</span>
              ) : null}
            </span>
            <span className="composer-agent-scope">{t(scopeBadgeKey(agent.scope))}</span>
            {agent.id === agentId ? <IconCheck size={13} /> : null}
          </button>
        ))
      )}
      <button
        type="button"
        role="menuitem"
        disabled={controlsBlocked}
        className="composer-plus-item composer-agent-manage"
        onClick={() => {
          setOpen(false);
          setSettingsTab("agents");
        }}
      >
        <span className="flex-1 text-left">{t("primaryAgent.manage")}</span>
      </button>
    </AnchoredMenu>
  );
}
