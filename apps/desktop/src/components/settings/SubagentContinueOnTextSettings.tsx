import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { SettingsToggle } from "../../components/ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

/**
 * Explicit termination for delegates.
 *
 * One toggle: off (the default, and what every settings document written
 * before this setting reads as) keeps the passive loop, where the last
 * non-empty assistant text ends the delegation and is delivered as its
 * report. On keeps the delegate running after an ordinary text reply, so
 * only its call to the runtime-owned terminate tool ends the run.
 */
export function SubagentContinueOnTextSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const enabled = settings.subagentContinueOnText === true;

  const toggle = async () => {
    try {
      await saveSettings({ subagentContinueOnText: !enabled });
    } catch (error) {
      // The switch reverts from the unchanged settings prop; the failure is
      // announced, never silently dropped.
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    }
  };

  return (
    <SettingsCard>
      <SettingsRow
        title={t("settings.subagentContinueOnTextTitle")}
        description={t("settings.subagentContinueOnTextDesc")}
      >
        <SettingsToggle
          checked={enabled}
          label={t("settings.subagentContinueOnTextTitle")}
          onChange={() => void toggle()}
        />
      </SettingsRow>
    </SettingsCard>
  );
}
