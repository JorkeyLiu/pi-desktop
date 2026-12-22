import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  BUILTIN_DEFAULT_AGENT_ID,
  availableAgents,
  normalizeAgentId,
  type AppSettings,
  type AgentDefinition,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import {
  agentDisplayLabel,
  agentDisplayName,
  agentEffectiveId,
} from "../../lib/agent-display";
import { useAppStore } from "../../stores/app-store";
import { SettingsRow } from "../../features/settings/primitives";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { agentErrorMessage } from "./agent-errors";

/**
 * Default primary Agent for new sessions (Settings > Chat). The catalog here
 * is explicitly the global one (`projectPath: null`): the default applies to
 * every project, so the row lists builtin plus global definitions only and
 * never inherits the open project's local ones. The row shows the identity the
 * launch actually resolves: a stored id no active definition answers (removed,
 * or switched off) reads as the builtin default instead of a raw orphan id.
 * Writes sync the deprecated `defaultMode` echo for older hosts.
 */
export function DefaultAgentRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [agents, setAgents] = useState<AgentDefinition[] | null>(null);
  const [busy, setBusy] = useState(false);
  const resetAgentDefaults = useAppStore(
    (state) => state.resetAgentDefaults,
  );
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      api
        .agentCatalog({ projectPath: null })
        .then((catalog) => {
          if (cancelled) return;
          // Belt and braces: a host that answers with project rows anyway must
          // not leak a project-only definition into a global default list.
          setAgents(
            (catalog.agents ?? []).filter(
              (agent) => agent.scope === "builtin" || agent.scope === "global",
            ),
          );
        })
        .catch((error) => {
          if (cancelled) return;
          showToast(agentErrorMessage(error, t), { variant: "error" });
        });
    void load();
    const offAgentChanged = api.onAgentDefinitionChanged(() => void load());
    return () => {
      cancelled = true;
      offAgentChanged();
    };
  }, [showToast, t]);

  // The deprecated generic echo is never an identity: settings without
  // `defaultAgentId` mean the builtin default, not the legacy mode word.
  const stored = normalizeAgentId(settings.defaultAgentId);
  // A catalog read that answered decides what the row shows, so the value
  // agrees with the launch; while the read is pending the stored id stands.
  const current = agents === null ? stored : agentEffectiveId(stored, agents);
  // A switched-off definition stays in the management list but is not an
  // active choice. The same shared filter governs this picker and the composer
  // picker; the identity the launch falls back to still resolves below.
  const activeAgents = availableAgents({ agents: agents ?? [] });
  const options =
    activeAgents.map((agent) => ({
      id: agent.id,
      label: agentDisplayName(agent, t),
    })) ?? [];
  const effective =
    options.some((option) => option.id === current) || agents === null
      ? options
      : [...options, { id: current, label: agentDisplayLabel(current, agents, t) }];

  return (
    <SettingsRow title={t("settings.defaultAgent")} description={t("settings.defaultAgentDesc")}>
      <SettingsMenuSelect
        className="settings-default-agent-select"
        label={t("settings.defaultAgent")}
        value={current}
        busy={busy}
        onChange={(id) => {
          const next = normalizeAgentId(id, BUILTIN_DEFAULT_AGENT_ID);
          setBusy(true);
          void saveSettings({ defaultAgentId: next, defaultMode: next })
            // The explicit default must reach future sessions instead of being
            // shadowed by an older project/global pick.
            .then(() => resetAgentDefaults())
            .finally(() => setBusy(false));
        }}
        options={effective}
      />
    </SettingsRow>
  );
}
