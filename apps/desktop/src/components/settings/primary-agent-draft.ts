/**
 * Draft state for the Primary-agent create/edit sheet.
 *
 * The document's frontmatter `id` is the only identity. `name` is optional
 * display text: a missing name and an explicitly cleared name are different
 * write intents. A draft therefore remembers which fields the user actually
 * touched — suggestions and document loads are programmatic and never count as
 * manual edits. A write only carries `name` when the user edited it, so opening
 * an ID-only external document and saving its body cannot add a name to disk.
 */
import { isValidPrimaryAgentId } from "@pi-desktop/shared";

export type PrimaryAgentScopeSelection = "global" | "project";

export type PrimaryAgentDraft = {
  id: string;
  name: string;
  /** True only after a real user input event on this field. */
  nameTouched: boolean;
  idTouched: boolean;
  description: string;
  prompt: string;
  scope: PrimaryAgentScopeSelection;
};

export type PrimaryAgentIdentityInput = {
  id: string;
  name?: string;
  description: string;
  prompt: string;
};

export function emptyPrimaryAgentDraft(
  scope: PrimaryAgentScopeSelection,
): PrimaryAgentDraft {
  return {
    id: "",
    name: "",
    nameTouched: false,
    idTouched: false,
    description: "",
    prompt: "",
    scope,
  };
}

/**
 * Loading a document never generates a suggestion and never marks a field as
 * manually edited, even when the name is absent.
 */
export function draftFromPrimaryAgent(agent: {
  id: string;
  name?: string;
  description?: string;
  prompt?: string;
  scope: string;
}): PrimaryAgentDraft {
  return {
    id: agent.id ?? "",
    name: agent.name ?? "",
    nameTouched: false,
    idTouched: false,
    description: agent.description ?? "",
    prompt: agent.prompt ?? "",
    scope: agent.scope === "project" ? "project" : "global",
  };
}

/** `code-reviewer` → `Code Reviewer`; only a usable id proposes a name. */
export function nameFromPrimaryAgentId(id: string): string {
  if (!isValidPrimaryAgentId(id)) return "";
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** `Code Reviewer` → `code-reviewer`; an unusable slug proposes nothing. */
export function idFromPrimaryAgentName(name: string): string {
  let slug = "";
  let lastDash = false;
  for (const char of name.trim().toLocaleLowerCase()) {
    if (/[a-z0-9]/.test(char)) {
      slug += char;
      lastDash = false;
    } else if (slug && !lastDash) {
      slug += "-";
      lastDash = true;
    }
  }
  const id = slug.slice(0, 64).replace(/-+$/, "");
  return isValidPrimaryAgentId(id) ? id : "";
}

/**
 * A user input on `id`. The peer is suggested only while it has not been
 * edited by the user; the suggestion itself never sets its touch flag.
 */
export function editPrimaryAgentId(
  draft: PrimaryAgentDraft,
  value: string,
  allowSuggestions = true,
): PrimaryAgentDraft {
  const next: PrimaryAgentDraft = { ...draft, id: value, idTouched: true };
  if (allowSuggestions && !draft.nameTouched) {
    const suggested = nameFromPrimaryAgentId(value.trim());
    if (suggested) next.name = suggested;
  }
  return next;
}

/**
 * A user input on `name`. Manual clearing locks the id peer but does not erase
 * an existing identity: only a usable slug proposes an id.
 */
export function editPrimaryAgentName(
  draft: PrimaryAgentDraft,
  value: string,
  allowSuggestions = true,
): PrimaryAgentDraft {
  const next: PrimaryAgentDraft = { ...draft, name: value, nameTouched: true };
  if (allowSuggestions && !draft.idTouched) {
    const suggested = idFromPrimaryAgentName(value);
    if (suggested) next.id = suggested;
  }
  return next;
}

/**
 * Only a touched name is written. An untouched name is omitted so the host
 * preserves the raw document's state, whether it had a name or not; a touched
 * empty name is an explicit clear and is sent as `""`.
 */
export function primaryAgentWriteInput(
  draft: PrimaryAgentDraft,
): PrimaryAgentIdentityInput {
  const name = draft.nameTouched ? draft.name.trim() : undefined;
  return {
    id: draft.id.trim(),
    ...(name !== undefined ? { name } : {}),
    description: draft.description.trim(),
    prompt: draft.prompt,
  };
}

export type PrimaryAgentDraftError = "idRequired" | "idInvalid" | "promptRequired";

/** Local validation keys, in the order the fields appear in the sheet. */
export function primaryAgentDraftError(draft: PrimaryAgentDraft): PrimaryAgentDraftError | null {
  const id = draft.id.trim();
  if (!id) return "idRequired";
  if (!isValidPrimaryAgentId(id)) return "idInvalid";
  if (!draft.prompt.trim()) return "promptRequired";
  return null;
}

/**
 * True when another adopted document in the same scope already states this id.
 * The editor's own original id is excluded, so keeping it never counts as a
 * duplicate with itself.
 */
export function isPrimaryAgentIdTaken(
  id: string,
  agents: readonly { id: string; scope: string }[],
  scope: PrimaryAgentScopeSelection,
  originalId: string | null,
): boolean {
  const candidate = id.trim();
  if (!candidate) return false;
  return agents.some(
    (agent) =>
      agent.scope === scope &&
      agent.id === candidate &&
      agent.id !== originalId,
  );
}
