import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../../stores/app-store";
import {
  AGENTS_VIEW_LABEL_KEYS,
  agentsViewForAnchor,
  type AgentsView,
} from "../../lib/settings-search";
import { SegmentedControl } from "../ui";
import { AgentPrimaryAgentsPage } from "./AgentPrimaryAgentsPage";
import { AgentSubagentsPage } from "./AgentSubagentsPage";

/**
 * Settings > Agent: one destination with two peer views — primary agents and
 * subagents — behind an in-page switch rather than another navigation level.
 * Each view is the existing page unchanged; the switch only decides which one
 * renders. Search arrivals land on the view that owns the anchored row (the
 * row-key index in lib/settings-search is the single source of truth), and
 * every other entry defaults to the primary view.
 */
export function AgentAgentsPage() {
  const { t } = useTranslation();
  const settingsAnchor = useAppStore((s) => s.settingsAnchor);
  const [view, setView] = useState<AgentsView>(
    () => agentsViewForAnchor(useAppStore.getState().settingsAnchor) ?? "primary",
  );

  // Same-tab search navigation while already on Agent: select the view that
  // renders the anchored row so the scroll effect finds it on retry.
  useEffect(() => {
    const next = agentsViewForAnchor(settingsAnchor);
    if (next !== null) setView(next);
  }, [settingsAnchor]);

  return (
    <div className="agent-capability-page agent-agents-page">
      <div className="agent-capability-toolbar">
        <SegmentedControl
          value={view}
          onChange={setView}
          role="tablist"
          label={t("settings.nav.agents")}
          options={[
            {
              value: "primary",
              label: t(AGENTS_VIEW_LABEL_KEYS.primary),
              id: "agents-view-primary",
              controls: "agents-panel-primary",
            },
            {
              value: "subagent",
              label: t(AGENTS_VIEW_LABEL_KEYS.subagent),
              id: "agents-view-subagent",
              controls: "agents-panel-subagent",
            },
          ]}
          className="agent-capability-segment"
          itemClassName="agent-capability-segment-btn"
        />
      </div>
      {view === "primary" ? (
        <div
          role="tabpanel"
          id="agents-panel-primary"
          aria-labelledby="agents-view-primary"
        >
          <AgentPrimaryAgentsPage />
        </div>
      ) : (
        <div
          role="tabpanel"
          id="agents-panel-subagent"
          aria-labelledby="agents-view-subagent"
        >
          <AgentSubagentsPage />
        </div>
      )}
    </div>
  );
}
