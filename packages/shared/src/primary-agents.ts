/**
 * Prompt-only primary Agent definitions.
 *
 * A primary Agent is a user-owned Markdown persona prompt. Definition fields
 * are only id, name, description, prompt, and scope — no tools, model,
 * permission, or thinking configuration. The builtin default id is `agent`;
 * project definitions shadow global ones, and user files shadow the builtin
 * by id.
 */
import type { PrimaryAgentId } from "./types/common.js";

export const BUILTIN_PRIMARY_AGENT_ID = "agent" as const;

/** Where a primary Agent definition comes from. */
export type PrimaryAgentScope = "builtin" | "global" | "project";

/** Read-only source metadata for a resolved definition. */
export type PrimaryAgentSource = {
  scope: PrimaryAgentScope;
  /** Absolute file path for file-backed definitions; absent for builtin. */
  path?: string;
};

/** A prompt-only primary Agent definition. */
export type PrimaryAgentDefinition = {
  id: string;
  name: string;
  description: string;
  /** Complete persona prompt: the Markdown body of the user file. */
  prompt: string;
  scope: PrimaryAgentScope;
  source?: PrimaryAgentSource;
  /** Validation notes that did not fail the session launch. */
  diagnostics?: string[];
};

/** Diagnostic for a primary Agent file that could not be adopted. */
export type PrimaryAgentDiagnostic = {
  path: string;
  scope: PrimaryAgentScope;
  message: string;
};

/** Catalog result: resolved definitions plus per-file diagnostics. */
export type PrimaryAgentCatalog = {
  agents: PrimaryAgentDefinition[];
  diagnostics: PrimaryAgentDiagnostic[];
};

export const PRIMARY_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export const MAX_PRIMARY_AGENTS = 64;
/** Per-file bound matching the user-subagent file cap. */
export const MAX_PRIMARY_AGENT_BYTES = 32 * 1024;
const MAX_NAME_CHARS = 80;
const MAX_DESCRIPTION_CHARS = 400;

function clip(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if ([...trimmed].length <= maxChars) return trimmed;
  return [...trimmed].slice(0, maxChars).join("");
}

function slugifyId(raw: string): string {
  let slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  if (!PRIMARY_AGENT_ID_PATTERN.test(slug)) slug = "";
  return slug;
}

/** Derive a definition id: explicit `id`, else filename stem slugged. */
export function primaryAgentIdFromFile(fileName: string, explicitId?: string): string {
  const explicit = (explicitId ?? "").trim().toLowerCase();
  if (explicit && PRIMARY_AGENT_ID_PATTERN.test(explicit)) return explicit;
  const stem = fileName.replace(/\.[^.]+$/, "");
  return slugifyId(stem);
}

export function isValidPrimaryAgentId(id: string): boolean {
  return PRIMARY_AGENT_ID_PATTERN.test(id);
}

/** Split optional YAML frontmatter (`name`, `description`) from the body. */
export function splitPrimaryAgentFrontmatter(content: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { body: content };
  const front = match[1];
  const body = content.slice(match[0].length);
  const pick = (key: string): string | undefined => {
    const line = front
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => entry.toLowerCase().startsWith(`${key}:`));
    if (!line) return undefined;
    let value = line.slice(key.length + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value.trim() || undefined;
  };
  return { name: pick("name"), description: pick("description"), body };
}

/**
 * Parse one Markdown file into a definition. Returns null with a diagnostic
 * reason when the file carries no usable persona prompt.
 */
export function parsePrimaryAgentMarkdown(
  fileName: string,
  content: string,
  scope: PrimaryAgentScope,
  path?: string,
): { agent: PrimaryAgentDefinition | null; diagnostic?: string } {
  const { name, description, body } = splitPrimaryAgentFrontmatter(content);
  const prompt = body.trim();
  if (!prompt) return { agent: null, diagnostic: "empty persona prompt" };
  const fromFrontmatter = (name ?? "").trim().toLowerCase();
  const id =
    (fromFrontmatter && PRIMARY_AGENT_ID_PATTERN.test(fromFrontmatter)
      ? fromFrontmatter
      : "") || primaryAgentIdFromFile(fileName, (name ?? "").trim());
  const resolvedId = id || primaryAgentIdFromFile(fileName);
  if (!resolvedId) return { agent: null, diagnostic: "unusable file name for agent id" };
  const fallbackName = fileName.replace(/\.[^.]+$/, "");
  const agent: PrimaryAgentDefinition = {
    id: resolvedId,
    name: clip(name ?? fallbackName, MAX_NAME_CHARS) || resolvedId,
    description: clip(description ?? "", MAX_DESCRIPTION_CHARS),
    prompt: prompt.slice(0, MAX_PRIMARY_AGENT_BYTES * 4),
    scope,
    ...(path ? { source: { scope, path } } : { source: { scope } }),
  };
  return { agent };
}

/**
 * Merge builtin, global, and project definitions. Later scopes shadow
 * earlier ones by id: project > global > builtin.
 */
export function resolvePrimaryAgentCatalog(input: {
  builtin: PrimaryAgentDefinition;
  global: PrimaryAgentDefinition[];
  project: PrimaryAgentDefinition[];
  diagnostics?: PrimaryAgentDiagnostic[];
}): PrimaryAgentCatalog {
  const merged = new Map<string, PrimaryAgentDefinition>();
  merged.set(input.builtin.id, input.builtin);
  for (const agent of [...input.global, ...input.project]) {
    if (!isValidPrimaryAgentId(agent.id)) continue;
    merged.set(agent.id, agent);
  }
  return {
    agents: [...merged.values()].sort((a, b) => a.id.localeCompare(b.id)),
    diagnostics: input.diagnostics ?? [],
  };
}

/** Normalize a stored agent id reference; legacy modes become the builtin. */
export function normalizePrimaryAgentRef(
  value: unknown,
  fallback: PrimaryAgentId = BUILTIN_PRIMARY_AGENT_ID,
): PrimaryAgentId {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed === "plan" || trimmed === "goal" || trimmed === "chat") {
    return BUILTIN_PRIMARY_AGENT_ID;
  }
  return PRIMARY_AGENT_ID_PATTERN.test(trimmed) ? trimmed : fallback;
}

/** Migrate a legacy app-settings document to `defaultAgentId`. */
export function migratePrimaryAgentSettings(
  settings: Record<string, unknown>,
): { agentId: string; changed: boolean } {
  const current = settings["defaultAgentId"];
  if (typeof current === "string" && current.trim()) {
    return { agentId: normalizePrimaryAgentRef(current), changed: false };
  }
  const legacy = settings["defaultMode"];
  if (typeof legacy === "string" && legacy.trim()) {
    return { agentId: normalizePrimaryAgentRef(legacy), changed: true };
  }
  return { agentId: BUILTIN_PRIMARY_AGENT_ID, changed: false };
}

/** RPC payloads for the host-owned `primaryAgents.*` catalog. */
export type PrimaryAgentUpsertInput = {
  /** Required for update/remove/read; optional for create (derived). */
  id?: string;
  name?: string;
  description?: string;
  /** Markdown persona prompt (file body). */
  prompt?: string;
  /** Explicit scope for create; update keeps the stored scope. */
  scope?: "global" | "project";
  /** Project path selecting the project scope. */
  projectPath?: string;
};

export type PrimaryAgentScopeQuery = {
  /** Project path selecting project-scoped definitions. */
  projectPath?: string;
};
