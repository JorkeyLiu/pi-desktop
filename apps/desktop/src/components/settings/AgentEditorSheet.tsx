import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  MAX_AGENT_MAX_TOKENS,
  AGENT_THINKING_LEVELS,
  isValidAgentId,
  type AgentDefinition,
  type AgentThinkingLevel,
} from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import {
  Button,
  Input,
  SegmentedControl,
  Textarea,
  TooltipButton,
  cx,
  portalOverlay,
} from "../ui";
import { IconFolderOpen, IconX } from "../icons";
import { useEscapeOwner, useSecondaryWindowActive } from "../../lib/secondary-window-context";
import { CapabilitySheetField } from "./AgentCapabilityLayout";
import {
  AGENT_ORDINARY_TOOLS,
  agentDraftError,
  editAgentId,
  editAgentName,
  type AgentDraft,
  type AgentScopeSelection,
} from "./agent-draft";
import {
  groupSubagentModelChoices,
  subagentModelChoices,
  subagentModelOrphanPin,
  subagentModelSelectValue,
} from "./subagent-models";
import { SubagentModelPicker } from "./SubagentModelPicker";
import { SubagentFallbackModels } from "./SubagentFallbackModels";
import { SettingsMenuSelect } from "./SettingsMenuSelect";

type ToolsMode = "all" | "explicit" | "none";

const MUTATING_ORDINARY_TOOLS = new Set(["Bash", "Edit", "Write"]);

function toolsMode(draft: AgentDraft): ToolsMode {
  if (draft.tools === "*") return "all";
  return draft.tools.length > 0 ? "explicit" : "none";
}

/**
 * Create/edit sheet for one unified agent definition.
 *
 * Identity is the declared `id`; name is optional display text. The tool
 * grant is an ordinary-tool selection only — `"*"` (every applicable
 * ordinary tool the environment offers), an explicit checkbox list, or none
 * (`[]`, a pure coordinator/reasoner). Delegation and position tools are
 * never offered here: they follow from the organization and the running
 * position. Model, fallback models, thinking level, and the output cap are
 * the agent's stored preferences; a session's explicit choice still wins at
 * run time. There is deliberately no delegate/permission/Task switch.
 *
 * Visible field order is Name, ID, Description, Tools, Prompt, then the
 * model preferences under Advanced. The two identity fields suggest each
 * other from user input only while the peer has not been edited by hand.
 */
export function AgentEditorSheet({
  draft,
  setDraft,
  editing,
  saving,
  projectAvailable,
  inlineError,
  onClearInlineError,
  onClose,
  onSave,
  onReveal,
}: {
  draft: AgentDraft;
  setDraft: (next: AgentDraft) => void;
  editing: AgentDefinition | null;
  saving: boolean;
  /** False when no project is selected: the project scope stays unavailable. */
  projectAvailable: boolean;
  /** A host-side rejection of the last save, shown next to the ID control. */
  inlineError?: string | null;
  onClearInlineError?: () => void;
  onClose: () => void;
  onSave: () => void;
  onReveal?: () => void;
}) {
  const { t } = useTranslation();
  const secondaryWindowActive = useSecondaryWindowActive();
  useEscapeOwner(secondaryWindowActive);
  const providers = useAppStore((state) => state.providers);
  const [attempted, setAttempted] = useState(false);

  useEffect(() => {
    if (!secondaryWindowActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saving, onClose, secondaryWindowActive]);

  const error = agentDraftError(draft);
  const draftErrors = attempted && error ? { [error]: true } : {};
  const idError =
    inlineError ??
    (draftErrors.idRequired
      ? t("settings.capabilityIdRequired")
      : draftErrors.idInvalid
        ? t("settings.capabilityIdInvalid")
        : undefined);
  const bodyError = draftErrors.promptRequired
    ? t("settings.capabilityBodyRequired")
    : undefined;
  const modelError = draftErrors.modelInvalid
    ? t("extensions.subagents.errorModel")
    : undefined;
  const maxTokensError = draftErrors.maxTokensInvalid
    ? t("extensions.subagents.errorMaxTokens")
    : undefined;
  const scopeLabel = editing
    ? t(editing.scope === "project" ? "primaryAgent.scopeProject" : "primaryAgent.scopeGlobal")
    : null;
  // A stored document already owns its identity: name-to-id suggestions are
  // reserved for creation, where neither field came from a document.
  const allowSuggestions = editing === null;

  const update = (next: AgentDraft) => {
    setDraft(next);
    onClearInlineError?.();
  };

  const save = () => {
    setAttempted(true);
    if (error) return;
    onSave();
  };

  const mode = toolsMode(draft);
  const explicitTools =
    draft.tools === "*" ? [] : draft.tools;
  // Tools outside the offered set stay visible and removable: a hand-written
  // ordinary tool the environment never offers must survive an edit.
  const toolOptions = useMemo(() => {
    const extras = explicitTools.filter(
      (tool) => !(AGENT_ORDINARY_TOOLS as readonly string[]).includes(tool),
    );
    return [
      ...AGENT_ORDINARY_TOOLS.map((tool) => ({ value: tool, label: tool })),
      ...extras.map((tool) => ({ value: tool, label: tool })),
    ];
  }, [explicitTools]);

  const toggleExplicitTool = (tool: string, checked: boolean) => {
    const allowedOrder = toolOptions.map((option) => option.value);
    const next = checked
      ? allowedOrder.filter(
          (candidate) => candidate === tool || explicitTools.includes(candidate),
        )
      : explicitTools.filter((candidate) => candidate !== tool);
    update({ ...draft, tools: next });
  };

  const setToolsMode = (next: ToolsMode) => {
    if (next === "all") update({ ...draft, tools: "*" });
    else if (next === "none") update({ ...draft, tools: [] });
    // Explicit-empty is represented as "none" in this model, so entering the
    // explicit mode from no tools (or from "*") seeds the full ordinary set;
    // keeping [] here would leave the mode stuck on "none".
    else if (explicitTools.length === 0) update({ ...draft, tools: [...AGENT_ORDINARY_TOOLS] });
    else update({ ...draft, tools: explicitTools });
  };

  const modelChoices = useMemo(() => subagentModelChoices(providers), [providers]);
  const modelGroups = useMemo(
    () => groupSubagentModelChoices(modelChoices),
    [modelChoices],
  );
  const orphanModel = subagentModelOrphanPin(draft.model, modelChoices);
  const modelValue = subagentModelSelectValue(draft.model, modelChoices);
  const [advancedOpen, setAdvancedOpen] = useState(!!editing);

  return portalOverlay(
    <div
      className="overlay ext-sheet-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        className="dialog ext-sheet"
        role="dialog"
        aria-modal
        aria-labelledby="agent-sheet-title"
        data-testid="agent-editor-sheet"
      >
        <div className="ext-sheet-head">
          <div>
            <h3 id="agent-sheet-title" className="ext-sheet-title">
              {editing ? t("primaryAgent.editTitle") : t("primaryAgent.createTitle")}
            </h3>
          </div>
          <TooltipButton
            type="button"
            className="ext-sheet-close"
            ariaLabel={t("common.close")}
            tooltip={t("common.close")}
            onClick={onClose}
          >
            <IconX size={14} />
          </TooltipButton>
        </div>

        <div className="ext-sheet-body">
          <CapabilitySheetField
            id="agent-name"
            label={t("settings.capabilityName")}
            hint={t("primaryAgent.nameHint")}
          >
            <Input
              id="agent-name"
              data-testid="agent-name-input"
              value={draft.name}
              autoFocus={!editing}
              placeholder={t("primaryAgent.namePlaceholder")}
              onChange={(event) =>
                update(editAgentName(draft, event.target.value, allowSuggestions))
              }
            />
          </CapabilitySheetField>

          <CapabilitySheetField
            id="agent-id"
            label={t("settings.capabilityId")}
            hint={t("primaryAgent.idHint")}
            error={idError}
          >
            <Input
              id="agent-id"
              data-testid="agent-id-input"
              value={draft.id}
              placeholder={t("primaryAgent.idPlaceholder")}
              aria-invalid={idError ? true : undefined}
              aria-describedby={idError ? "agent-id-error" : undefined}
              onChange={(event) =>
                update(editAgentId(draft, event.target.value, allowSuggestions))
              }
            />
          </CapabilitySheetField>

          <CapabilitySheetField
            id="agent-description"
            label={t("settings.capabilityDescription")}
            hint={t("primaryAgent.descriptionHint")}
          >
            <Textarea
              id="agent-description"
              data-testid="agent-description-input"
              value={draft.description}
              rows={2}
              placeholder={t("primaryAgent.descriptionPlaceholder")}
              onChange={(event) => update({ ...draft, description: event.target.value })}
            />
          </CapabilitySheetField>

          <div className="block space-y-1.5" data-testid="agent-tools-field">
            <div className="text-sm text-text-secondary" id="agent-tools-label">
              {t("extensions.subagents.tools")}
            </div>
            <SegmentedControl
              value={mode}
              onChange={setToolsMode}
              options={[
                {
                  value: "all",
                  label: t("agent.toolsAll", { defaultValue: "All ordinary tools" }),
                },
                {
                  value: "explicit",
                  label: t("agent.toolsExplicit", { defaultValue: "Specific tools" }),
                },
                {
                  value: "none",
                  label: t("agent.toolsNone", { defaultValue: "No tools" }),
                },
              ]}
              label={t("extensions.subagents.tools")}
              role="radiogroup"
            />
            {mode === "explicit" ? (
              <div
                className="ext-tool-pick"
                role="group"
                aria-label={t("extensions.subagents.tools")}
              >
                {toolOptions.map((option) => {
                  const tool = option.value;
                  const checked = explicitTools.includes(tool);
                  return (
                    <label
                      key={tool}
                      className={cx(
                        "ext-tool-opt",
                        checked && "is-on",
                        MUTATING_ORDINARY_TOOLS.has(tool) && "is-mutating",
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(event) => toggleExplicitTool(tool, event.target.checked)}
                      />
                      <code>{option.label}</code>
                    </label>
                  );
                })}
              </div>
            ) : null}
            <p className="ext-sheet-field-hint">
              {t("agent.toolsHint", {
                defaultValue:
                  "Ordinary tools only. Delegation follows the organization below, never this list.",
              })}
            </p>
          </div>

          <CapabilitySheetField
            id="agent-prompt"
            label={t("settings.capabilityBody")}
            hint={t("primaryAgent.promptHint")}
            error={bodyError}
          >
            <Textarea
              id="agent-prompt"
              data-testid="agent-prompt-input"
              value={draft.prompt}
              rows={10}
              spellCheck={false}
              placeholder={t("primaryAgent.promptPlaceholder")}
              aria-invalid={bodyError ? true : undefined}
              aria-describedby={bodyError ? "agent-prompt-error" : undefined}
              onChange={(event) => update({ ...draft, prompt: event.target.value })}
            />
          </CapabilitySheetField>

          <div className="ext-sheet-advanced">
            <button
              type="button"
              className="ext-sheet-advanced-toggle"
              aria-expanded={advancedOpen}
              aria-controls="agent-sheet-advanced"
              onClick={() => setAdvancedOpen((current) => !current)}
            >
              {t("settings.advanced")}
            </button>
            <div id="agent-sheet-advanced" className="ext-sheet-advanced-body" hidden={!advancedOpen}>
              <div className="ext-field-pair">
                <div className="block space-y-1.5">
                  <div className="text-sm text-text-secondary">
                    {t("extensions.subagents.model")}
                  </div>
                  {modelChoices.length === 0 ? (
                    <div className="ext-field-empty">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          useAppStore.getState().setSettingsTab("agent");
                        }}
                      >
                        {t("extensions.subagents.modelPickEmptyAction")}
                      </Button>
                    </div>
                  ) : (
                    <div data-testid="agent-model-pin-field">
                      <SubagentModelPicker
                        value={modelValue}
                        groups={modelGroups}
                        orphanPin={orphanModel}
                        onChange={(next) => update({ ...draft, model: next })}
                      />
                    </div>
                  )}
                  {modelError ? (
                    <p className="ext-sheet-error" role="alert">
                      {modelError}
                    </p>
                  ) : null}
                </div>
                <div className="block space-y-1.5">
                  <div className="text-sm text-text-secondary">
                    {t("extensions.subagents.thinking")}
                  </div>
                  <SettingsMenuSelect
                    fullWidth
                    label={t("extensions.subagents.thinking")}
                    value={draft.thinkingLevel}
                    onChange={(id) =>
                      update({
                        ...draft,
                        thinkingLevel: id as AgentThinkingLevel | "",
                      })
                    }
                    options={[
                      { id: "", label: t("extensions.subagents.thinkingInherit") },
                      { id: "omit", label: t("extensions.subagents.thinkingOmit") },
                      ...AGENT_THINKING_LEVELS.filter((level) => level !== "omit").map(
                        (level) => ({ id: level, label: level }),
                      ),
                    ]}
                  />
                </div>
              </div>
              <div data-testid="agent-fallback-models-field">
                <SubagentFallbackModels
                  primary={draft.model}
                  values={draft.fallbackModels}
                  choices={modelChoices}
                  providers={providers}
                  onChange={(fallbackModels) => update({ ...draft, fallbackModels })}
                />
              </div>
              <div className="block space-y-1.5">
                <div className="text-sm text-text-secondary">
                  {t("extensions.subagents.maxTokens")}
                </div>
                <Input
                  type="number"
                  min={1}
                  max={MAX_AGENT_MAX_TOKENS}
                  data-testid="agent-max-tokens-input"
                  placeholder={t("extensions.subagents.maxTokensDefault")}
                  value={draft.maxTokens > 0 ? String(draft.maxTokens) : ""}
                  aria-invalid={maxTokensError ? true : undefined}
                  onChange={(event) =>
                    update({
                      ...draft,
                      maxTokens: Number.parseInt(event.target.value, 10) || 0,
                    })
                  }
                />
                {maxTokensError ? (
                  <p className="ext-sheet-error" role="alert">
                    {maxTokensError}
                  </p>
                ) : null}
              </div>
            </div>
          </div>

          <div className="block space-y-1.5">
            <div className="text-sm text-text-secondary" id="agent-scope-label">
              {t("primaryAgent.scope")}
            </div>
            {editing ? (
              <p className="ext-sheet-static" aria-labelledby="agent-scope-label">
                {scopeLabel}
              </p>
            ) : (
              <SegmentedControl
                value={draft.scope}
                onChange={(value) =>
                  update({ ...draft, scope: value as AgentScopeSelection })
                }
                options={[
                  { value: "global", label: t("primaryAgent.scopeGlobal") },
                  { value: "project", label: t("primaryAgent.scopeProject") },
                ]}
                label={t("primaryAgent.scope")}
                role="group"
              />
            )}
            {!editing && !projectAvailable ? (
              <p className="ext-sheet-note">{t("primaryAgent.scopeProjectUnavailable")}</p>
            ) : null}
          </div>
        </div>

        <div className="ext-sheet-actions">
          {editing && onReveal ? (
            <Button variant="ghost" onClick={onReveal}>
              <IconFolderOpen size={13} />
              {t("settings.capabilityReveal")}
            </Button>
          ) : null}
          <div className="ext-sheet-actions-end">
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              data-testid="agent-editor-save"
              onClick={save}
              disabled={
                saving ||
                !!inlineError ||
                (!editing && !projectAvailable && draft.scope === "project")
              }
            >
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </div>
      </div>
    </div>,
  );
}

export { isValidAgentId };
