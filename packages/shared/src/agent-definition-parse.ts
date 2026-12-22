/**
 * Parsing of one unified agent document (flat frontmatter + Markdown body)
 * into an {@link AgentDefinition} without provenance. Retired keys and
 * non-ordinary tool names are diagnosed and ignored, never honored.
 */
import {
  AGENT_NON_ORDINARY_TOOLS,
  DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_AGENT_MAX_DURATION_SECONDS,
  MAX_AGENT_IDLE_TIMEOUT_SECONDS,
  MAX_AGENT_MAX_DURATION_SECONDS,
  MAX_AGENT_MAX_TOKENS,
  MIN_AGENT_IDLE_TIMEOUT_SECONDS,
  MIN_AGENT_MAX_DURATION_SECONDS,
  MIN_AGENT_MAX_TOKENS,
  isValidAgentId,
} from "./agent-tools.js";
import type {
  AgentDefinition,
  AgentModelPin,
  AgentToolsSelection,
} from "./agent-definition-types.js";
import { AGENT_THINKING_LEVELS, type AgentThinkingLevel } from "./types.js";

export type AgentParseResult =
  | { ok: true; definition: Omit<AgentDefinition, "scope" | "source" | "projectPath">; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

type Frontmatter = Map<string, string | string[]>;

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[-_\s]/g, "");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** Flat frontmatter subset: `key: value` scalars and inline/block lists. */
function splitFrontmatter(raw: string): { frontmatter: Frontmatter; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const frontmatter: Frontmatter = new Map();
  if (!normalized.startsWith("---\n")) {
    return { frontmatter, body: normalized.trim() };
  }
  const end = normalized.indexOf("\n---", 3);
  if (end === -1) return { frontmatter, body: normalized.trim() };
  const block = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^[ \t]*\n/, "");

  let lastKey: string | null = null;
  for (const line of block.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = line.match(/^[ \t]*-[ \t]+(.*)$/);
    if (item && lastKey) {
      const existing = frontmatter.get(lastKey);
      const list = Array.isArray(existing) ? existing : [];
      const value = unquote(item[1]);
      if (value) list.push(value);
      frontmatter.set(lastKey, list);
      continue;
    }
    const pair = line.match(/^([A-Za-z][A-Za-z0-9_\- ]*):[ \t]*(.*)$/);
    if (!pair) continue;
    lastKey = normalizeKey(pair[1]);
    const value = pair[2].trim();
    frontmatter.set(lastKey, value ? unquote(value) : []);
  }
  return { frontmatter, body: body.trim() };
}

function asScalar(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (Array.isArray(value) && value.length === 1) return value[0];
  return undefined;
}

function asList(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  const inner = value.replace(/^\[/, "").replace(/\]$/, "");
  return inner
    .split(",")
    .map((entry) => unquote(entry))
    .filter((entry) => entry.length > 0);
}

/** `model: <provider>/<model>` compact spelling, or `provider:` + `model:`. */
function parseModelPin(
  frontmatter: Frontmatter,
  errors: string[],
): AgentModelPin | undefined {
  const declaredProvider = asScalar(frontmatter.get("provider"))?.trim();
  const declaredModel = asScalar(frontmatter.get("model"))?.trim();
  if (!declaredProvider && !declaredModel) return undefined;
  if (!declaredModel) {
    errors.push("`provider` given without `model`");
    return undefined;
  }
  if (declaredProvider) {
    return { providerId: declaredProvider, modelId: declaredModel };
  }
  const slash = declaredModel.indexOf("/");
  if (slash <= 0 || slash === declaredModel.length - 1) {
    errors.push(
      `\`model\` must be "<provider>/<model>" or paired with \`provider\` (got "${declaredModel}")`,
    );
    return undefined;
  }
  return {
    providerId: declaredModel.slice(0, slash),
    modelId: declaredModel.slice(slash + 1),
  };
}

function parseMaxTokens(value: string | undefined, warnings: string[]): number | undefined {
  if (!value || value.trim().toLowerCase() === "none") return undefined;
  const parsed = Number(value);
  if (parsed === 0) return undefined;
  if (!Number.isInteger(parsed) || parsed < MIN_AGENT_MAX_TOKENS) {
    warnings.push(`ignoring invalid \`maxTokens\` "${value}" (following the model limit)`);
    return undefined;
  }
  if (parsed > MAX_AGENT_MAX_TOKENS) {
    warnings.push(`clamping \`maxTokens\` ${parsed} to ${MAX_AGENT_MAX_TOKENS}`);
    return MAX_AGENT_MAX_TOKENS;
  }
  return parsed;
}

function parseTimeoutSeconds(
  value: string | undefined,
  key: "idle-timeout" | "max-duration",
  fallback: number,
  minimum: number,
  maximum: number,
  warnings: string[],
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || !Number.isFinite(parsed)) {
    warnings.push(`ignoring invalid \`${key}\` "${value}" (using ${fallback})`);
    return fallback;
  }
  const clamped = Math.min(maximum, Math.max(minimum, parsed));
  if (clamped !== parsed) {
    warnings.push(`clamping \`${key}\` ${parsed} to ${clamped}`);
  }
  return clamped;
}

/** Frontmatter keys from the retired families, diagnosed rather than honored. */
const RETIRED_AGENT_KEYS = [
  "candelegate",
  "inherittools",
  "permission",
  "availability",
  "parent",
] as const;

/**
 * Parse one unified agent document.
 *
 * Rules: `id` must be declared (never derived from the file name or the
 * display name) and valid; `description` and a non-empty body are required;
 * `name` falls back to the id for display. `tools` absent means `"*"`
 * (the primary-era ambient default — editors always write tools
 * explicitly), `tools: []` means no ordinary tools, and `"*"` means every
 * applicable ordinary tool in the environment. Retired keys
 * (`canDelegate`, `inheritTools`, `permission`, `availability`, `parent`)
 * and non-ordinary tool names are ignored with warnings, never honored.
 */
export function parseAgentDefinition(raw: string): AgentParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { frontmatter, body } = splitFrontmatter(raw);

  for (const key of RETIRED_AGENT_KEYS) {
    if (frontmatter.has(key)) {
      warnings.push(`ignoring retired \`${key}\` key: it is not part of an agent definition`);
    }
  }

  const id = asScalar(frontmatter.get("id"))?.trim() ?? "";
  if (!id) errors.push("missing `id` (identity is declared, never derived)");
  else if (!isValidAgentId(id)) {
    errors.push(
      `invalid id "${id}": use lowercase letters, digits and dashes (max 64 chars); plan/goal/chat are reserved`,
    );
  }

  const name = asScalar(frontmatter.get("name"))?.trim() || id;

  const description = asScalar(frontmatter.get("description"))?.trim() ?? "";
  if (!description) errors.push("missing `description`");

  let tools: AgentToolsSelection;
  if (!frontmatter.has("tools")) {
    tools = "*";
  } else {
    const declared = asList(frontmatter.get("tools"));
    if (declared.includes("*")) {
      if (declared.length > 1) {
        errors.push("`*` cannot be combined with named tools");
      }
      tools = "*";
    } else {
      const accepted: string[] = [];
      for (const tool of declared) {
        if (tool === "inherit") {
          warnings.push("ignoring `inherit`: tools are `*`, an explicit list, or `[]`");
        } else if (AGENT_NON_ORDINARY_TOOLS.includes(tool)) {
          warnings.push(
            `ignoring non-ordinary tool "${tool}": delegation and position tools come from organization and runtime position, not the definition`,
          );
        } else if (!accepted.includes(tool)) {
          accepted.push(tool);
        }
      }
      tools = accepted;
    }
  }

  const model = parseModelPin(frontmatter, errors);
  const fallbackModels: AgentModelPin[] = [];
  for (const value of asList(frontmatter.get("fallbackmodels"))) {
    const pin = parseModelPin(new Map([["model", value]]), errors);
    if (
      pin &&
      !fallbackModels.some(
        (entry) => entry.providerId === pin.providerId && entry.modelId === pin.modelId,
      )
    ) {
      fallbackModels.push(pin);
    }
  }

  const declaredThinking = asScalar(frontmatter.get("thinkinglevel"));
  let thinkingLevel: AgentThinkingLevel | undefined;
  if (declaredThinking) {
    const candidate = declaredThinking.trim().toLowerCase();
    if ((AGENT_THINKING_LEVELS as readonly string[]).includes(candidate)) {
      thinkingLevel = candidate as AgentThinkingLevel;
    }
    else warnings.push(`ignoring unknown thinking level "${declaredThinking}"`);
  }

  const prompt = body.trim();
  const maxTokens = parseMaxTokens(asScalar(frontmatter.get("maxtokens")), warnings);
  if (!prompt) errors.push("document body is empty (nothing to instruct)");

  if (errors.length > 0 || !id) return { ok: false, errors, warnings };

  return {
    ok: true,
    definition: {
      id,
      name,
      description,
      prompt,
      tools,
      ...(model ? { model } : {}),
      ...(fallbackModels.length ? { fallbackModels } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      idleTimeoutSeconds: parseTimeoutSeconds(
        asScalar(frontmatter.get("idletimeout")) ?? asScalar(frontmatter.get("idletimeoutseconds")),
        "idle-timeout",
        DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS,
        MIN_AGENT_IDLE_TIMEOUT_SECONDS,
        MAX_AGENT_IDLE_TIMEOUT_SECONDS,
        warnings,
      ),
      maxDurationSeconds: parseTimeoutSeconds(
        asScalar(frontmatter.get("maxduration")) ?? asScalar(frontmatter.get("maxdurationseconds")),
        "max-duration",
        DEFAULT_AGENT_MAX_DURATION_SECONDS,
        MIN_AGENT_MAX_DURATION_SECONDS,
        MAX_AGENT_MAX_DURATION_SECONDS,
        warnings,
      ),
    },
    warnings,
  };
}
