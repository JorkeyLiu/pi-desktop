import { useTranslation } from "react-i18next";
import type {
  AppSettings,
  MainSelfHandoffSettings,
} from "@pi-desktop/shared";
import {
  DEFAULT_MAIN_HANDOFF_PERCENT,
  DEFAULT_MAIN_HANDOFF_TOKENS,
  mainHandoffKTokensToTokens,
  mainHandoffTokensToKTokens,
  mainSelfHandoffBounds,
  normalizeMainSelfHandoffSettings,
} from "@pi-desktop/shared";
import { roundSubagentThresholdValue } from "../../lib/subagent-settings-save";
import { useAppStore } from "../../stores/app-store";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { SubagentThresholdRow } from "./SubagentThresholdRow";

/** Stored section, whatever shape it has; the normalizer resolves it. */
function storedSection(settings: AppSettings): unknown {
  return (settings as { mainSelfHandoff?: unknown }).mainSelfHandoff;
}

/**
 * Storage unit → the unit this row edits.
 *
 * The token trigger is stored in tokens and edited in k tokens; the percent
 * trigger is stored and edited as whole percent of the model's full window.
 * Both conversions are the shared ones, so the runtime and the settings UI
 * cannot disagree about what a saved number means.
 */
function toDisplay(kind: string, stored: number): number {
  if (kind === "context-tokens") return mainHandoffTokensToKTokens(stored);
  return stored;
}

function toStored(kind: string, display: number): number {
  if (kind === "context-tokens") return mainHandoffKTokensToTokens(display);
  return Math.floor(display);
}

/** Display bounds per enabled kind; the off option carries no value. */
function displayBounds(): Record<string, readonly [number, number]> {
  const bounds: Record<string, readonly [number, number]> = {};
  for (const kind of ["context-tokens", "context-percent"] as const) {
    const range = mainSelfHandoffBounds(kind);
    if (!range) continue;
    bounds[kind] = [toDisplay(kind, range[0]), toDisplay(kind, range[1])] as const;
  }
  return bounds;
}

/**
 * The main agent rolling its own context over at a configured threshold.
 *
 * One shaded full-width row in the primary-agent area of the Agent settings
 * page (its own section above the subagent execution section), mirroring the
 * subagent self-handoff row: the feature name on the left, the trigger
 * (off / context size / context percent) and its bounded value on the right.
 * Main-session only — delegates never read this setting. Defaults to off,
 * which is exactly what every settings document written before this setting
 * reads as.
 *
 * The runtime model is model-authored, not an automatic rebuild: when the
 * next request's estimated occupancy reaches the threshold at a safe turn
 * boundary, the runtime transiently asks the main model to write its own
 * handoff (the core-owned `MainHandoff` final-turn-end tool); the following
 * provider context is the generic message-flow projection plus that latest
 * handoff injection. No summary is generated. Percent is a share of the
 * model's full configured context window, and the runtime's next-request
 * occupancy estimate — not the exact figure the context display shows — is
 * authoritative for firing.
 *
 * A saved change takes effect like a model switch: an in-flight request is
 * untouched, and the next prompt's launch captures the new threshold (the
 * runtime is recreated through its launch comparison). There is deliberately
 * no live setter for the running runtime.
 */
export function MainSelfHandoffSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const resolved = normalizeMainSelfHandoffSettings(
    storedSection(settings) as MainSelfHandoffSettings | null | undefined,
  );
  const displayValue =
    resolved.kind === "off" || resolved.value === undefined
      ? undefined
      : toDisplay(resolved.kind, resolved.value);

  const unitLabel =
    resolved.kind === "context-tokens"
      ? t("settings.mainSelfHandoffUnitKTokens")
      : resolved.kind === "context-percent"
        ? t("settings.mainSelfHandoffUnitPercent")
        : "";

  const save = async (next: MainSelfHandoffSettings) => {
    try {
      await saveSettings({
        mainSelfHandoff: next,
      } as Partial<AppSettings>);
    } catch (error) {
      // The draft stays as typed and the card reverts from the unchanged
      // settings prop; the failure is announced, never silently dropped.
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    }
  };

  const defaults = {
    "context-tokens": toDisplay("context-tokens", DEFAULT_MAIN_HANDOFF_TOKENS),
    "context-percent": DEFAULT_MAIN_HANDOFF_PERCENT,
  } as const;

  return (
    <SettingsCard>
      <SettingsRow
        title={t("settings.mainSelfHandoffTitle")}
        description={`${t("settings.mainSelfHandoffDesc")} ${t("settings.mainSelfHandoffKindDesc")}`}
      >
        <SubagentThresholdRow
          label={t("settings.mainSelfHandoffTitle")}
          valueLabel={t("settings.mainSelfHandoffThreshold")}
          kind={resolved.kind}
          value={displayValue}
          options={[
            {
              id: "context-tokens",
              label: t("settings.mainSelfHandoffKindContextTokens"),
            },
            {
              id: "context-percent",
              label: t("settings.mainSelfHandoffKindContextPercent"),
            },
            { id: "off", label: t("settings.mainSelfHandoffKindOff") },
          ]}
          valueBounds={displayBounds()}
          defaults={defaults}
          unit={unitLabel}
          step={1}
          round={roundSubagentThresholdValue}
          onSelectKind={(kind, value) =>
            void save(
              kind === "off" || value === undefined
                ? { kind: "off" }
                : ({ kind, value: toStored(kind, value) } as MainSelfHandoffSettings),
            )
          }
          onCommitValue={(kind, value) =>
            void save({
              kind,
              value: toStored(kind, value),
            } as MainSelfHandoffSettings)
          }
        />
      </SettingsRow>
    </SettingsCard>
  );
}
