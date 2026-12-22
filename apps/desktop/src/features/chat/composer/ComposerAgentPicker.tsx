import { useCallback, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type {
  AgentDefinition,
  AgentScope,
  SessionThinkingLevel,
} from "@pi-desktop/shared";
import { api } from "../../../lib/api";
import type { ModelSelectionSource } from "../../../lib/session-model";
import {
  agentCatalogScope,
  agentDisplayLabel,
  agentDisplayName,
  agentEffectiveId,
  agentSelectableAgents,
  agentSwitchModelConfig,
} from "../../../lib/agent-display";
import { subagentModelDisplay } from "../../../components/settings/subagent-models";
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
    modelSelectionSource?: ModelSelectionSource | null;
    thinkingLevel: SessionThinkingLevel;
  }) => Promise<unknown>;
  showToast: (message: string, options?: { variant?: "info" | "error" | "success" }) => void;
  onCloseOtherMenus: () => void;
};

function scopeBadgeKey(scope: AgentScope): string {
  if (scope === "global") return "primaryAgent.scopeGlobal";
  if (scope === "project") return "primaryAgent.scopeProject";
  return "primaryAgent.scopeBuiltin";
}



/**
 * Agent selector for the composer toolbar. Any enabled agent may be started
 * directly, regardless of organization. Selecting one applies that agent's
 * stored model preference when it has one (see agentSwitchModelConfig);
 * an explicit in-session model choice made afterwards still wins, and this
 * never decides a delegate child's model.
 *
 * The catalog is resolved on mount, on project change, and when the active id
 * changes, so the chip paints the definition's name before the menu ever opens.
 * Opening refreshes the list in place: the already-resolved label stays on the
 * chip while the reply is pending instead of falling back to the raw id.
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
  const [agents, setAgents] = useState<AgentDefinition[] | null>(null);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const providers = useAppStore((s) => s.providers);
  const rememberAgent = useAppStore((s) => s.rememberAgent);
  const agentLabel = (agent: AgentDefinition) => agentDisplayName(agent, t);
  const requestRef = useRef(0);
  const lastAgentIdRef = useRef(agentId);

  /*
   * One catalog read at a time: a reply from an earlier request (previous
   * project, previous id, disposed picker) never overwrites the current one.
   */
  const refresh = useCallback(() => {
    const request = requestRef.current + 1;
    requestRef.current = request;
    api
      .agentCatalog(agentCatalogScope(projectPath))
      .then((catalog) => {
        if (request !== requestRef.current) return;
        setAgents(catalog.agents);
      })
      .catch((error) => {
        if (request !== requestRef.current) return;
        showToast(error instanceof Error ? error.message : String(error), {
          variant: "error",
        });
      });
  }, [projectPath, showToast]);

  /* Resolve the catalog on mount and after every project change; disposing a
     request invalidates its late reply. */
  useEffect(() => {
    refresh();
    return () => {
      requestRef.current += 1;
    };
  }, [refresh]);

  /* An id selected in another session or draft must resolve its name without
     opening the menu. This effect only runs when the id actually changes. */
  useEffect(() => {
    if (lastAgentIdRef.current === agentId) return;
    lastAgentIdRef.current = agentId;
    refresh();
  }, [agentId, refresh]);

  /* Opening re-reads the list so an edit made elsewhere shows up immediately;
     the previous catalog and its labels stay on screen until the reply lands. */
  useEffect(() => {
    if (!open) return;
    refresh();
  }, [open, refresh]);

  useEffect(() => api.onAgentDefinitionChanged(() => refresh()), [refresh]);

  const chipLabel = agentDisplayLabel(agentId, agents ?? undefined, t);
  // The menu's checked row is the identity the session actually runs, so it
  // agrees with the chip: a stored id no active definition answers (removed,
  // deleted, or switched off) is checked on the builtin default the launch
  // resolves.
  const effectiveAgentId = agentEffectiveId(agentId, agents ?? undefined);
  // Management lists disabled definitions so they stay visible and editable;
  // only the shared active filter decides what a user may select here, and the
  // builtin fallback row keeps the effective default selectable when a
  // switched-off user file has replaced the catalog's builtin row. The chip
  // resolves the stored id against the full catalog, so disabling a selected
  // persona relabels the chip but never rewrites that saved choice.
  const selectableAgents = agentSelectableAgents(agentId, agents ?? undefined);

  const select = async (next: AgentDefinition) => {
    // The stored id is still the source of truth for a write: clicking the row
    // that already supplies the persona closes the menu without touching the
    // session, while a stale or removed stored id is replaced by this explicit
    // choice of the identity the run already resolved.
    if (next.id === agentId) {
      rememberAgent(next, projectPath);
      setOpen(false);
      return;
    }
    setOpen(false);
    try {
      // A definition pin spells its provider by vendor key or display name,
      // never by row id; resolve that alias to the configured row before
      // it becomes the session's provider, or the Composer cannot find the
      // provider (by id) and silently blocks sending. An unresolvable pin
      // keeps the current session values untouched: launch-time pin
      // resolution still applies it, without blocking the send.
      const pin = next.model;
      const resolvedPin =
        pin?.providerId && pin?.modelId
          ? subagentModelDisplay(`${pin.providerId}/${pin.modelId}`, providers)
          : null;
      const switchConfig = agentSwitchModelConfig(next, {
        providerId,
        modelId,
        thinkingLevel,
      });
      const modelConfig = resolvedPin
        ? { ...switchConfig, providerId: resolvedPin.providerId, modelId: resolvedPin.modelId }
        : pin?.providerId && pin?.modelId
          ? { ...switchConfig, providerId, modelId, modelSelectionSource: undefined }
          : switchConfig;
      await configureActiveSession({
        agentId: next.id,
        providerId: modelConfig.providerId,
        modelId: modelConfig.modelId,
        modelSelectionSource: modelConfig.modelSelectionSource,
        thinkingLevel: (modelConfig.thinkingLevel ?? thinkingLevel) as SessionThinkingLevel,
      });
      rememberAgent(next, projectPath);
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
          data-testid="composer-agent-picker"
          className={`icon-btn mode-chip composer-agent-chip ${open ? "active" : ""}`}
          tooltip={t("primaryAgent.select")}
          ariaLabel={`${t("primaryAgent.select")}: ${chipLabel}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={controlsBlocked}
          onClick={() => {
            onCloseOtherMenus();
            setOpen((value) => !value);
          }}
        >
          <IconUser size={14} aria-hidden="true" />
          <span className="composer-mode-chip-label text-sm">{chipLabel}</span>
          <IconChevronDown size={12} />
        </TooltipButton>
      )}
    >
      {agents === null ? (
        <div className="composer-agent-status" role="status">
          {t("common.loading")}
        </div>
      ) : (
        <div className="composer-agent-list">
          {selectableAgents.map((agent) => (
            <button
              key={`${agent.scope}:${agent.id}`}
              type="button"
              role="menuitemradio"
              aria-checked={agent.id === effectiveAgentId}
              disabled={controlsBlocked}
              className={`composer-plus-item composer-agent-item ${agent.id === effectiveAgentId ? "active" : ""}`}
              data-testid={`composer-agent-option-${agent.id}`}
              title={agent.description || undefined}
              onClick={() => void select(agent)}
            >
              <span className="composer-agent-copy">
                <span className="composer-agent-name">{agentLabel(agent)}</span>
                {agent.description ? (
                  <span className="composer-agent-description">{agent.description}</span>
                ) : null}
              </span>
              <span className="composer-agent-scope">{t(scopeBadgeKey(agent.scope))}</span>
              <span className="composer-agent-check" aria-hidden="true">
                {agent.id === effectiveAgentId ? <IconCheck size={13} /> : null}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="composer-agent-footer">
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
      </div>
    </AnchoredMenu>
  );
}
