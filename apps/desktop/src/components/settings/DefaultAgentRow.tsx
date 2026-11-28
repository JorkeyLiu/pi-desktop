import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  BUILTIN_PRIMARY_AGENT_ID,
  normalizeAgentId,
  type AppSettings,
  type PrimaryAgentDefinition,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { SettingsRow } from "../../features/settings/primitives";
import { SettingsMenuSelect } from "./SettingsMenuSelect";

/**
 * Default primary Agent for new sessions (Settings > Chat). The catalog
 * covers builtin plus global definitions; a stored id that no longer resolves
 * (e.g. a removed project agent) is kept as an orphan option so the row
 * still shows the effective value. Writes sync the deprecated `defaultMode`
 * echo for older hosts.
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
  const [agents, setAgents] = useState<PrimaryAgentDefinition[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .primaryAgentCatalog({})
      .then((catalog) => {
        if (!cancelled) setAgents(catalog.agents ?? []);
      })
      .catch((error) => {
        if (!cancelled) {
          showToast(error instanceof Error ? error.message : String(error), {
            variant: "error",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [showToast]);

  const current = normalizeAgentId(settings.defaultAgentId ?? settings.defaultMode);
  const options =
    agents?.map((agent) => ({
      id: agent.id,
      label: agent.name?.trim() || agent.id,
    })) ?? [];
  const effective =
    options.some((option) => option.id === current) || agents === null
      ? options
      : [...options, { id: current, label: current }];

  return (
    <SettingsRow title={t("settings.defaultAgent")} description={t("settings.defaultAgentDesc")}>
      <SettingsMenuSelect
        className="settings-default-agent-select"
        label={t("settings.defaultAgent")}
        value={current}
        busy={busy}
        onChange={(id) => {
          const next = normalizeAgentId(id, BUILTIN_PRIMARY_AGENT_ID);
          setBusy(true);
          void saveSettings({ defaultAgentId: next, defaultMode: next }).finally(() =>
            setBusy(false),
          );
        }}
        options={effective}
      />
    </SettingsRow>
  );
}
