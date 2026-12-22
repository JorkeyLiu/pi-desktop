/**
 * Draft state and write models for the unified agent create/edit sheet.
 *
 * One definition shape serves every agent: identity (`id`, declared, never
 * derived at write time), display name, description, persona prompt,
 * ordinary-tool selection (`"*"` | explicit list | `[]`), and the stored
 * model preferences (`model` object pin, `fallbackModels`, `thinkingLevel`,
 * `maxTokens`). Opening a document and saving it untouched must reproduce
 * every field — the write input always carries the full selection, and the
 * model preferences are sent as explicit values or explicit `null` clears.
 */
import {
  AGENT_NON_ORDINARY_TOOLS,
  MAX_AGENT_MAX_TOKENS,
  isValidAgentId,
  type AgentDefinition,
  type AgentModelPin,
  type AgentThinkingLevel,
  type AgentToolsSelection,
  type AgentUpsertInput,
} from "@pi-desktop/shared";
import { subagentModelPinParts } from "./subagent-models";

export type AgentScopeSelection = "global" | "project";

/** Ordinary tools the sheet offers as checkboxes (the former subagent set). */
export const AGENT_ORDINARY_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "BrowserPreview",
  "Bash",
  "Edit",
  "Write",
] as const;

export type AgentDraft = {
  id: string;
  /** True only after a real user input event on this field. */
  nameTouched: boolean;
  idTouched: boolean;
  name: string;
  description: string;
  prompt: string;
  scope: AgentScopeSelection;
  /** `"*"` = every applicable ordinary tool; otherwise the explicit list (`[]` = none). */
  tools: AgentToolsSelection;
  /** Stored model preference as a `provider/model` pin string, or "" for none. */
  model: string;
  fallbackModels: string[];
  thinkingLevel: AgentThinkingLevel | "";
  /** `0` means no cap of our own (follow the model's published limit). */
  maxTokens: number;
};

const NON_ORDINARY = new Set<string>(AGENT_NON_ORDINARY_TOOLS);

/** Drop non-ordinary names (delegation/position tools are never selected here). */
export function ordinaryToolList(tools: readonly string[]): string[] {
  return tools.filter((tool) => !NON_ORDINARY.has(tool));
}

export function emptyAgentDraft(scope: AgentScopeSelection): AgentDraft {
  return {
    id: "",
    nameTouched: false,
    idTouched: false,
    name: "",
    description: "",
    prompt: "",
    scope,
    tools: [],
    model: "",
    fallbackModels: [],
    thinkingLevel: "",
    maxTokens: 0,
  };
}

/**
 * Loading a document never generates a suggestion and never marks a field as
 * manually edited, even when the name is absent. Every stored preference is
 * carried into the draft so an edit that touches one field cannot drop the
 * others.
 */
export function draftFromAgent(agent: AgentDefinition): AgentDraft {
  return {
    id: agent.id ?? "",
    nameTouched: false,
    idTouched: false,
    name: agent.name ?? "",
    description: agent.description ?? "",
    prompt: agent.prompt ?? "",
    scope: agent.scope === "project" ? "project" : "global",
    tools: agent.tools === "*" ? "*" : ordinaryToolList(agent.tools ?? []),
    model: agent.model ? `${agent.model.providerId}/${agent.model.modelId}` : "",
    fallbackModels: (agent.fallbackModels ?? []).map(
      (pin) => `${pin.providerId}/${pin.modelId}`,
    ),
    thinkingLevel: agent.thinkingLevel ?? "",
    maxTokens: agent.maxTokens ?? 0,
  };
}

/** `code-reviewer` → `Code Reviewer`; only a usable id proposes a name. */
export function nameFromAgentId(id: string): string {
  if (!isValidAgentId(id)) return "";
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** `Code Reviewer` → `code-reviewer`; an unusable slug proposes nothing. */
export function idFromAgentName(name: string): string {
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
  return isValidAgentId(id) ? id : "";
}

/**
 * A user input on `id`. The peer is suggested only while it has not been
 * edited by the user; the suggestion itself never sets its touch flag.
 */
export function editAgentId(
  draft: AgentDraft,
  value: string,
  allowSuggestions = true,
): AgentDraft {
  const next: AgentDraft = { ...draft, id: value, idTouched: true };
  if (allowSuggestions && !draft.nameTouched) {
    const suggested = nameFromAgentId(value.trim());
    if (suggested) next.name = suggested;
  }
  return next;
}

/**
 * A user input on `name`. Manual clearing locks the id peer but does not erase
 * an existing identity: only a usable slug proposes an id.
 */
export function editAgentName(
  draft: AgentDraft,
  value: string,
  allowSuggestions = true,
): AgentDraft {
  const next: AgentDraft = { ...draft, name: value, nameTouched: true };
  if (allowSuggestions && !draft.idTouched) {
    const suggested = idFromAgentName(value);
    if (suggested) next.id = suggested;
  }
  return next;
}

function pinFromString(pin: string): AgentModelPin | null {
  const parts = subagentModelPinParts(pin.trim());
  if (!parts) return null;
  return { providerId: parts.providerPart, modelId: parts.modelId };
}

/**
 * The full write input for one save. `tools` is always written explicitly;
 * an untouched name is omitted so the host preserves the raw document's
 * state, while a touched empty name is an explicit clear. Model preferences
 * round-trip losslessly: a pin the picker cannot offer yet (orphan) stays a
 * valid `provider/model` string and is written back as the same object pin.
 */
export function agentWriteInput(draft: AgentDraft): AgentUpsertInput {
  const name = draft.nameTouched ? draft.name.trim() : undefined;
  const model = pinFromString(draft.model);
  const fallbackModels = draft.fallbackModels
    .map(pinFromString)
    .filter((pin): pin is AgentModelPin => pin !== null);
  return {
    id: draft.id.trim(),
    ...(name !== undefined ? { name } : {}),
    description: draft.description.trim(),
    prompt: draft.prompt,
    tools: draft.tools === "*" ? "*" : ordinaryToolList(draft.tools),
    model,
    fallbackModels,
    thinkingLevel: draft.thinkingLevel === "" ? null : draft.thinkingLevel,
    maxTokens: draft.maxTokens > 0 ? draft.maxTokens : null,
  };
}

export type AgentDraftError = "idRequired" | "idInvalid" | "promptRequired" | "modelInvalid" | "maxTokensInvalid";

/** Local validation keys, in the order the fields appear in the sheet. */
export function agentDraftError(draft: AgentDraft): AgentDraftError | null {
  const id = draft.id.trim();
  if (!id) return "idRequired";
  if (!isValidAgentId(id)) return "idInvalid";
  if (!draft.prompt.trim()) return "promptRequired";
  if (
    [draft.model, ...draft.fallbackModels].some(
      (pin) => pin.trim() && !pinFromString(pin),
    )
  ) {
    return "modelInvalid";
  }
  if (
    !Number.isInteger(draft.maxTokens) ||
    draft.maxTokens < 0 ||
    draft.maxTokens > MAX_AGENT_MAX_TOKENS
  ) {
    return "maxTokensInvalid";
  }
  return null;
}

/**
 * True when another adopted document in the same scope already states this id.
 * The editor's own original id is excluded, so keeping it never counts as a
 * duplicate with itself.
 */
export function isAgentIdTaken(
  id: string,
  agents: readonly { id: string; scope: string }[],
  scope: AgentScopeSelection,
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
