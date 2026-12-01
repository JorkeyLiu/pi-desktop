import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PrimaryAgentDefinition } from "@pi-desktop/shared";
import { isValidPrimaryAgentId } from "@pi-desktop/shared";
import {
  Button,
  Input,
  SegmentedControl,
  Textarea,
  TooltipButton,
  portalOverlay,
} from "../ui";
import { IconFolderOpen, IconX } from "../icons";
import { useEscapeOwner, useSecondaryWindowActive } from "../../lib/secondary-window-context";
import { CapabilitySheetField } from "./AgentCapabilityLayout";
import {
  draftFromPrimaryAgent,
  editPrimaryAgentId,
  editPrimaryAgentName,
  emptyPrimaryAgentDraft,
  primaryAgentDraftError,
  type PrimaryAgentDraft,
  type PrimaryAgentScopeSelection,
} from "./primary-agent-draft";

export type {
  PrimaryAgentDraft,
  PrimaryAgentScopeSelection,
} from "./primary-agent-draft";
export { draftFromPrimaryAgent, emptyPrimaryAgentDraft } from "./primary-agent-draft";

/** I18n keys for every local drafting problem visible after a save attempt. */
function draftErrorKeys(draft: PrimaryAgentDraft): { id?: string; body?: string } {
  const keys: { id?: string; body?: string } = {};
  const id = draft.id.trim();
  if (!id) keys.id = "settings.capabilityIdRequired";
  else if (!isValidPrimaryAgentId(id)) keys.id = "settings.capabilityIdInvalid";
  if (!draft.prompt.trim()) keys.body = "settings.capabilityBodyRequired";
  return keys;
}

/**
 * Create/edit sheet for one primary Agent. A primary Agent is only a
 * user-owned Markdown persona prompt, so the sheet exposes name, id,
 * description, persona prompt, and scope — never tools, model, permission,
 * or thinking controls.
 *
 * Visible field order is Name, ID, Description, Body. ID is required and is
 * the only identity; Name is optional, and a document that never had a name
 * keeps it absent unless the user edits that field. The two fields suggest
 * each other from user input only while the peer has not been edited by hand;
 * loading a document and programmatic suggestions mark neither field dirty.
 */
export function PrimaryAgentEditorSheet({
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
  draft: PrimaryAgentDraft;
  setDraft: (next: PrimaryAgentDraft) => void;
  editing: PrimaryAgentDefinition | null;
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
  const [attempted, setAttempted] = useState(false);

  useEffect(() => {
    if (!secondaryWindowActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saving, onClose, secondaryWindowActive]);

  const errors = attempted ? draftErrorKeys(draft) : {};
  const idError = inlineError ?? (errors.id ? t(errors.id) : undefined);
  const bodyError = errors.body ? t(errors.body) : undefined;
  const scopeLabel = editing
    ? t(editing.scope === "project" ? "primaryAgent.scopeProject" : "primaryAgent.scopeGlobal")
    : null;
  // A stored document already owns its identity: name-to-id suggestions are
  // reserved for creation, where neither field came from a document.
  const allowSuggestions = editing === null;

  const update = (next: PrimaryAgentDraft) => {
    setDraft(next);
    onClearInlineError?.();
  };

  const save = () => {
    setAttempted(true);
    if (primaryAgentDraftError(draft)) return;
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
          <CapabilitySheetField
            id="primary-agent-name"
            label={t("settings.capabilityName")}
            hint={t("primaryAgent.nameHint")}
          >
            <Input
              id="primary-agent-name"
              value={draft.name}
              autoFocus={!editing}
              placeholder={t("primaryAgent.namePlaceholder")}
              onChange={(event) =>
                update(editPrimaryAgentName(draft, event.target.value, allowSuggestions))
              }
            />
          </CapabilitySheetField>

          <CapabilitySheetField
            id="primary-agent-id"
            label={t("settings.capabilityId")}
            hint={t("primaryAgent.idHint")}
            error={idError}
          >
            <Input
              id="primary-agent-id"
              value={draft.id}
              placeholder={t("primaryAgent.idPlaceholder")}
              aria-invalid={idError ? true : undefined}
              aria-describedby={idError ? "primary-agent-id-error" : undefined}
              onChange={(event) =>
                update(editPrimaryAgentId(draft, event.target.value, allowSuggestions))
              }
            />
          </CapabilitySheetField>

          <CapabilitySheetField
            id="primary-agent-description"
            label={t("settings.capabilityDescription")}
            hint={t("primaryAgent.descriptionHint")}
          >
            <Textarea
              id="primary-agent-description"
              value={draft.description}
              rows={2}
              placeholder={t("primaryAgent.descriptionPlaceholder")}
              onChange={(event) =>
                update({ ...draft, description: event.target.value })
              }
            />
          </CapabilitySheetField>

          <CapabilitySheetField
            id="primary-agent-prompt"
            label={t("settings.capabilityBody")}
            hint={t("primaryAgent.promptHint")}
            error={bodyError}
          >
            <Textarea
              id="primary-agent-prompt"
              value={draft.prompt}
              rows={10}
              spellCheck={false}
              placeholder={t("primaryAgent.promptPlaceholder")}
              aria-invalid={bodyError ? true : undefined}
              aria-describedby={bodyError ? "primary-agent-prompt-error" : undefined}
              onChange={(event) => update({ ...draft, prompt: event.target.value })}
            />
          </CapabilitySheetField>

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
                onChange={(value) =>
                  update({ ...draft, scope: value as PrimaryAgentScopeSelection })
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
