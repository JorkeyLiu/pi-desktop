import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  GLOBAL_SCOPE,
  resolveScope,
  type ActivationScope,
  type AgentCapabilityLevel,
  type UserSkillRecord,
} from "@pi-desktop/shared";
import { Button, HelpIcon, Input, SegmentedControl, SettingsToggle, Textarea, TooltipButton, portalOverlay } from "../ui";
import { CapabilitySheetField } from "./AgentCapabilityLayout";
import { IconFolderOpen, IconX } from "../icons";
import { useEscapeOwner, useSecondaryWindowActive } from "../../lib/secondary-window-context";

/** Hard cap host-core enforces on a skill document. */
export const MAX_SKILL_BYTES = 128 * 1024;

export type SkillDraft = {
  id: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
  scope: ActivationScope;
};

/**
 * The starter document, written so the first thing the user sees is a skill that
 * would already work. An empty editor teaches nothing about the format; a
 * heading plus steps is the shape every good skill has.
 */
export function skillTemplate(name: string): string {
  const title = name.trim() || "New skill";
  return `# ${title}

## When to use this
Describe the situation that should make the model reach for this skill.

## Steps
1. ...
2. ...

## Notes
Anything the model would otherwise guess wrong.
`;
}

export function emptySkillDraft(): SkillDraft {
  return {
    id: "",
    name: "",
    description: "",
    body: "",
    enabled: true,
    scope: GLOBAL_SCOPE,
  };
}

export function draftFromSkill(record: UserSkillRecord, body: string): SkillDraft {
  return {
    id: record.id,
    name: record.name,
    description: record.description ?? "",
    body,
    enabled: record.enabled,
    scope: resolveScope(record.scope),
  };
}

/** Mirror of host-core's `slugify`, so the id shown matches the one stored. */
export function skillSlug(value: string): string {
  let slug = "";
  let lastDash = false;
  for (const char of value.trim().toLocaleLowerCase()) {
    if (/[a-z0-9]/.test(char)) {
      slug += char;
      lastDash = false;
    } else if (slug && !lastDash) {
      slug += "-";
      lastDash = true;
    }
  }
  return slug.slice(0, 64).replace(/-+$/, "");
}

/** I18n key for each invalid field, so errors attach to the control at fault. */
export function skillDraftErrorKeys(draft: SkillDraft): {
  name?: string;
  description?: string;
  body?: string;
} {
  const keys: { name?: string; description?: string; body?: string } = {};
  if (!draft.name.trim()) keys.name = "extensions.skills.errorName";
  else if (!skillSlug(draft.name) && !draft.id) keys.name = "extensions.skills.errorSlug";
  if (!draft.description.trim()) keys.description = "extensions.skills.errorDescription";
  if (!draft.body.trim()) keys.body = "extensions.skills.errorBody";
  else if (new TextEncoder().encode(draft.body).length > MAX_SKILL_BYTES) {
    keys.body = "extensions.skills.errorTooBig";
  }
  return keys;
}

/** Returns an i18n key for the first problem, or null when the draft can save. */
export function skillDraftError(draft: SkillDraft): string | null {
  const keys = skillDraftErrorKeys(draft);
  return keys.name ?? keys.description ?? keys.body ?? null;
}

/**
 * Where the document will be written, and whether it starts active.
 *
 * Creating offers the same Global / Project selector the Agent sheet has:
 * Global is the default, and Project is only offered while the page's
 * visible project picker names a project, so the choice can never fall back
 * to a hidden workspace project. Editing keeps the document's own level as
 * static text — a skill is never silently retargeted while it is open.
 * Enabled is a separate, plainly labeled control: it only ever flipped
 * `enabled`, never the destination.
 */
function ManagementScope({
  draft,
  setDraft,
  level,
  projectName,
  projectAvailable,
  showSelector,
  onLevelChange,
}: {
  draft: SkillDraft;
  setDraft: (next: SkillDraft) => void;
  level: AgentCapabilityLevel;
  projectName?: string;
  projectAvailable: boolean;
  /** True only while creating: editing keeps the document's own level. */
  showSelector: boolean;
  onLevelChange: (level: AgentCapabilityLevel) => void;
}) {
  const { t } = useTranslation();
  const projectLabel = projectName || t("settings.currentProject");
  // Creating names the destination the new skill will land in; editing
  // keeps the document's own level as static text.
  const targetNote = showSelector
    ? level === "global"
      ? t("settings.skillCreateGlobalTarget")
      : t("settings.skillCreateProjectTarget", { project: projectLabel })
    : level === "global"
      ? t("settings.globalScope")
      : t("settings.projectScope", { project: projectLabel });
  const targetHint = showSelector
    ? level === "global"
      ? t("settings.skillCreateGlobalHint")
      : t("settings.skillCreateProjectHint", { project: projectLabel })
    : level === "global"
      ? t("settings.globalScopeDescription")
      : t("settings.projectScopeDescription");
  return (
    <div className="agent-mcp-scope">
      <div className="agent-mcp-scope-copy">
        <span className="agent-mcp-scope-label">
          {targetNote}
          <HelpIcon label={targetHint} />
        </span>
        {showSelector ? (
          <SegmentedControl
            value={level}
            onChange={(value) => onLevelChange(value as AgentCapabilityLevel)}
            options={[
              { value: "global", label: t("primaryAgent.scopeGlobal") },
              { value: "project", label: t("primaryAgent.scopeProject"), disabled: !projectAvailable },
            ]}
            label={t("settings.scope")}
            role="radiogroup"
          />
        ) : null}
        {showSelector && !projectAvailable ? (
          <p className="ext-sheet-note">{t("settings.skillProjectUnavailable")}</p>
        ) : null}
      </div>
      <div className="agent-mcp-scope-copy">
        <span className="agent-mcp-scope-label">{t("settings.skillEnabled")}</span>
        <SettingsToggle
          checked={draft.enabled}
          label={t("settings.enableCapability", { name: draft.name || draft.id })}
          onChange={() => setDraft({ ...draft, enabled: !draft.enabled })}
        />
      </div>
    </div>
  );
}

/**
 * Create/edit sheet for one user skill.
 *
 * The description field is required and sits above the body because it is the
 * only part the model reads before deciding to open the skill at all (D174) —
 * treating it as optional metadata would make a well-written skill invisible.
 */
export function SkillEditorSheet({
  draft,
  setDraft,
  editing,
  saving,
  level,
  projectName,
  projectAvailable,
  onLevelChange,
  onClose,
  onSave,
  onReveal,
}: {
  draft: SkillDraft;
  setDraft: (next: SkillDraft) => void;
  editing: UserSkillRecord | null;
  saving: boolean;
  level: AgentCapabilityLevel;
  projectName?: string;
  /** The snapshot taken when the sheet opened: a project is named at all. */
  projectAvailable: boolean;
  onLevelChange: (level: AgentCapabilityLevel) => void;
  onClose: () => void;
  onSave: () => void;
  onReveal?: () => void;
}) {
  const { t } = useTranslation();
  const secondaryWindowActive = useSecondaryWindowActive();
  useEscapeOwner(secondaryWindowActive);
  const [nameTouched, setNameTouched] = useState(!!editing);
  const [attempted, setAttempted] = useState(false);
  const errorKey = skillDraftError(draft);
  const errors = attempted ? skillDraftErrorKeys(draft) : {};
  // The starter document means a new skill draft is never empty; what makes it
  // pristine is that the parts only the user can write are still blank.
  const pristine = !editing && !draft.name.trim() && !draft.description.trim();
  const bytes = new TextEncoder().encode(draft.body).length;
  const slug = draft.id || skillSlug(draft.name);

  useEffect(() => {
    if (!secondaryWindowActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saving, onClose, secondaryWindowActive]);

  const set = <K extends keyof SkillDraft>(key: K, value: SkillDraft[K]) =>
    setDraft({ ...draft, [key]: value });

  // Naming a new skill seeds the body once, so the editor is never a blank page
  // but never overwrites something the user has started writing either.
  const setName = (value: string) => {
    const next: SkillDraft = { ...draft, name: value };
    if (!nameTouched && !editing && !draft.body.trim()) next.body = skillTemplate(value);
    setDraft(next);
  };

  // An explicit attempt turns required-field problems into field-local errors;
  // the pristine create sheet keeps its Save button inert until the user names it.
  const save = () => {
    setAttempted(true);
    if (errorKey) return;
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
      <div className="dialog ext-sheet" role="dialog" aria-modal aria-labelledby="skill-sheet-title">
        <div className="ext-sheet-head">
          <div>
            <h3 id="skill-sheet-title" className="ext-sheet-title">
              {editing ? t("extensions.skills.editTitle") : t("extensions.skills.addTitle")}
            </h3>
            <p className="ext-sheet-sub">{t("extensions.skills.sheetSubtitle")}</p>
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
            id="skill-name"
            label={t("settings.capabilityName")}
            hint={
              slug
                ? t("extensions.skills.slugHint", { id: slug })
                : t("extensions.skills.nameHint")
            }
            error={errors.name ? t(errors.name) : undefined}
          >
            <Input
              id="skill-name"
              value={draft.name}
              autoFocus={!editing}
              placeholder={t("extensions.skills.namePlaceholder")}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? "skill-name-error" : undefined}
              onChange={(event) => {
                setNameTouched(true);
                setName(event.target.value);
              }}
            />
          </CapabilitySheetField>

          <CapabilitySheetField
            id="skill-description"
            label={t("settings.capabilityDescription")}
            hint={t("extensions.skills.descriptionHint")}
            error={errors.description ? t(errors.description) : undefined}
          >
            <Textarea
              id="skill-description"
              value={draft.description}
              rows={2}
              placeholder={t("extensions.skills.descriptionPlaceholder")}
              aria-invalid={errors.description ? true : undefined}
              aria-describedby={errors.description ? "skill-description-error" : undefined}
              onChange={(event) => set("description", event.target.value)}
            />
          </CapabilitySheetField>

          <CapabilitySheetField
            id="skill-body"
            label={t("settings.capabilityBody")}
            hint={t("extensions.skills.bodyHint")}
            error={errors.body ? t(errors.body) : undefined}
            trailing={
              <span
                className={
                  bytes > MAX_SKILL_BYTES
                    ? "ext-byte-count is-over"
                    : bytes > MAX_SKILL_BYTES * 0.8
                      ? "ext-byte-count is-near"
                      : "ext-byte-count"
                }
              >
                {t("extensions.skills.bytes", {
                  used: Math.round(bytes / 1024),
                  max: Math.round(MAX_SKILL_BYTES / 1024),
                })}
              </span>
            }
          >
            <Textarea
              id="skill-body"
              className="ext-skill-body"
              value={draft.body}
              rows={14}
              spellCheck={false}
              placeholder={skillTemplate("")}
              aria-invalid={errors.body ? true : undefined}
              aria-describedby={errors.body ? "skill-body-error" : undefined}
              onChange={(event) => set("body", event.target.value)}
            />
          </CapabilitySheetField>

          <div className="ext-field-group">
            <div className="ext-field-label">
              {t("settings.scope")}
              <HelpIcon label={t("settings.scopeHint")} />
            </div>
            <ManagementScope
              draft={draft}
              setDraft={setDraft}
              level={level}
              projectName={projectName}
              projectAvailable={projectAvailable}
              showSelector={!editing}
              onLevelChange={onLevelChange}
            />
          </div>
        </div>

        <div className="ext-sheet-actions">
          {editing && onReveal ? (
            <Button variant="ghost" onClick={onReveal}>
              <IconFolderOpen size={13} />
              {t("settings.capabilityReveal")}
            </Button>
          ) : (
            <span className="ext-sheet-note">{t("extensions.skills.sheetNote")}</span>
          )}
          <div className="ext-sheet-actions-end">
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={save}
              disabled={
                saving ||
                (pristine && !!errorKey) ||
                (!editing && level === "project" && !projectAvailable)
              }
              title={errorKey ? t(errorKey) : undefined}
            >
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
