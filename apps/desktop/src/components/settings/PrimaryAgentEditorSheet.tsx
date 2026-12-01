import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PrimaryAgentDefinition } from "@pi-desktop/shared";
import { Button, HelpIcon, Input, SegmentedControl, Textarea, TooltipButton, portalOverlay } from "../ui";
import { IconX } from "../icons";
import { useEscapeOwner, useSecondaryWindowActive } from "../../lib/secondary-window-context";

export type PrimaryAgentScopeSelection = "global" | "project";

export type PrimaryAgentDraft = {
  name: string;
  description: string;
  prompt: string;
  scope: PrimaryAgentScopeSelection;
};

export function emptyPrimaryAgentDraft(
  scope: PrimaryAgentScopeSelection,
): PrimaryAgentDraft {
  return { name: "", description: "", prompt: "", scope };
}

export function draftFromPrimaryAgent(
  agent: PrimaryAgentDefinition,
): PrimaryAgentDraft {
  return {
    name: agent.name ?? "",
    description: agent.description ?? "",
    prompt: agent.prompt ?? "",
    scope: agent.scope === "project" ? "project" : "global",
  };
}

/**
 * Create/edit sheet for one primary Agent. A primary Agent is only a
 * user-owned Markdown persona prompt, so the sheet exposes name,
 * description, persona prompt, and scope — never tools, model, permission,
 * or thinking controls. Update keeps the stored scope; only create chooses
 * it.
 *
 * Labeling: the name, description, and prompt controls own explicit
 * `<label for>` associations, and a validation message is described by
 * `aria-describedby` / `aria-invalid` on the control while living outside
 * every label. The scope row is a plain field group: the segmented control
 * keeps its own accessible name, and a stored scope renders as static text
 * instead of a control that would imply it can be changed.
 */
export function PrimaryAgentEditorSheet({
  draft,
  setDraft,
  editing,
  saving,
  projectAvailable,
  onClose,
  onSave,
}: {
  draft: PrimaryAgentDraft;
  setDraft: (next: PrimaryAgentDraft) => void;
  editing: PrimaryAgentDefinition | null;
  saving: boolean;
  /** False when no project is selected: the project scope stays unavailable. */
  projectAvailable: boolean;
  onClose: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  const secondaryWindowActive = useSecondaryWindowActive();
  useEscapeOwner(secondaryWindowActive);
  const [attempted, setAttempted] = useState(false);

  useEffect(() => {
    if (!secondaryWindowActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saving, onClose, secondaryWindowActive]);

  const nameError = attempted && !draft.name.trim() ? t("primaryAgent.nameRequired") : undefined;
  const promptError =
    attempted && !draft.prompt.trim() ? t("primaryAgent.promptRequired") : undefined;
  const scopeLabel = editing
    ? t(editing.scope === "project" ? "primaryAgent.scopeProject" : "primaryAgent.scopeGlobal")
    : null;

  const save = () => {
    setAttempted(true);
    if (!draft.name.trim() || !draft.prompt.trim()) return;
    onSave();
  };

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
        aria-labelledby="primary-agent-sheet-title"
      >
        <div className="ext-sheet-head">
          <div>
            <h3 id="primary-agent-sheet-title" className="ext-sheet-title">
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
          <div className="block space-y-1.5">
            <label className="block text-sm text-text-secondary" htmlFor="primary-agent-name">
              {t("primaryAgent.name")}
            </label>
            <Input
              id="primary-agent-name"
              value={draft.name}
              autoFocus={!editing}
              placeholder={t("primaryAgent.namePlaceholder")}
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? "primary-agent-name-error" : undefined}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
            {nameError ? (
              <p id="primary-agent-name-error" className="ext-sheet-error" role="alert">
                {nameError}
              </p>
            ) : null}
          </div>

          <div className="block space-y-1.5">
            <div className="text-sm text-text-secondary" id="primary-agent-scope-label">
              {t("primaryAgent.scope")}
            </div>
            {editing ? (
              <p className="ext-sheet-static" aria-labelledby="primary-agent-scope-label">
                {scopeLabel}
              </p>
            ) : (
              <SegmentedControl
                value={draft.scope}
                onChange={(value) => setDraft({ ...draft, scope: value })}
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

          <div className="block space-y-1.5">
            <label className="block text-sm text-text-secondary" htmlFor="primary-agent-description">
              {t("primaryAgent.description")}
            </label>
            <Input
              id="primary-agent-description"
              value={draft.description}
              placeholder={t("primaryAgent.descriptionPlaceholder")}
              onChange={(event) =>
                setDraft({ ...draft, description: event.target.value })
              }
            />
          </div>

          <div className="block space-y-1.5">
            <div className="text-sm text-text-secondary">
              <label htmlFor="primary-agent-prompt">{t("primaryAgent.prompt")}</label>
              <HelpIcon label={t("primaryAgent.promptHint")} />
            </div>
            <Textarea
              id="primary-agent-prompt"
              value={draft.prompt}
              rows={10}
              placeholder={t("primaryAgent.promptPlaceholder")}
              aria-invalid={promptError ? true : undefined}
              aria-describedby={promptError ? "primary-agent-prompt-error" : undefined}
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
            />
            {promptError ? (
              <p id="primary-agent-prompt-error" className="ext-sheet-error" role="alert">
                {promptError}
              </p>
            ) : null}
          </div>
        </div>

        <div className="ext-sheet-actions">
          <div className="ext-sheet-actions-end">
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={save}
              disabled={saving || (!editing && !projectAvailable && draft.scope === "project")}
            >
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </div>
      </div>
    </div>,
  );
}
