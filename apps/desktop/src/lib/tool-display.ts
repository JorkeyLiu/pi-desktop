export type ToolAction =
  | "read"
  | "list"
  | "search"
  | "write"
  | "edit"
  | "run"
  | "fetch"
  | "fork"
  | "delegate"
  | "todo"
  | "use"
  /* Built-in on-demand tools with their own presentation (D192 follow-up). */
  | "skill"
  | "toolSearch"
  | "mode"
  | "context"
  | "browser"
  | "image"
  | "schedule"
  /* The child-facing parent-conversation read: its own action, never `read`,
     so file-read presentation (path hints, the read block) can never claim it. */
  | "parentRead";

const SUMMARY_KEYS: Record<ToolAction, string[]> = {
  read: ["path", "file_path", "filePath"],
  list: ["path", "pattern", "glob"],
  search: ["query", "pattern", "path"],
  write: ["path", "file_path", "filePath"],
  edit: ["path", "file_path", "filePath"],
  run: ["command", "cmd"],
  fetch: ["url", "query"],
  fork: ["prompt", "task", "description", "name"],
  // `description` is the short label the model writes for the delegation; the
  // `task` brief is a paragraph and belongs in the expanded detail. A lifecycle
  // tool (ADR 0089) carries only delegation ids, which read as bare UUIDs, so
  // it summarizes from the agent names in its own result roster instead (D268).
  delegate: ["description", "agent"],
  // The checklist title carries the state; the list itself belongs to the
  // expanded body, never to the collapsed row as a serialized array.
  todo: [],
  // `Skill` is called with the exact skill id; its document is the body.
  skill: ["id", "name"],
  toolSearch: ["query"],
  // The mode comes from the tool name (`EnterPlanMode`), not from an argument.
  mode: [],
  context: [],
  // The parent read's hint is the keyword it filtered by (see the exact-name
  // summary rule below); listed here so the action is complete.
  parentRead: ["query"],
  // `BrowserPreview` takes the file it previews.
  browser: ["path", "url"],
  // The prompt lives inside `items[0]`, so it is read explicitly below.
  image: [],
  schedule: ["title", "id", "name"],
  use: [
    "command",
    "cmd",
    "path",
    "file_path",
    "filePath",
    "url",
    "query",
    "pattern",
    "prompt",
  ],
};

/** Argument keys that hold a filesystem path rather than free text. */
const PATH_ARG_KEYS = new Set(["path", "file_path", "filePath"]);

/**
 * Scalar labels a plugin/MCP tool is likely to summarize with. Reading one of
 * these beats printing the argument object, which is what an unrecognized tool
 * used to get (a serialized blob in the collapsed row).
 */
const GENERIC_SUMMARY_KEYS = [
  "description",
  "title",
  "name",
  "label",
  "task",
  "prompt",
  "query",
  "pattern",
  "url",
  "path",
  "id",
  "text",
  "message",
  "reason",
  "command",
];

function compact(value: string, limit = 220) {
  const singleLine = value.replace(/\s+/g, " ").trim();
  return singleLine.length > limit
    ? `${singleLine.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
    : singleLine;
}

export function formatToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function bareToolName(toolName?: string): string {
  return (toolName || "")
    .split(".")
    .pop()!
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * The asktool question tool, matched on the exact bare name so a provider
 * namespace (`functions.asktool`) still reaches its own card while a plugin
 * tool that merely contains the word keeps the generic presentation.
 */
export function isAskToolName(toolName?: string): boolean {
  return bareToolName(toolName) === "asktool";
}

/**
 * The self-handoff built-in, matched on the exact bare name for the same reason
 * as the question tool: a provider namespace (`functions.SubagentHandoff`) still
 * reaches its own row, while a plugin tool whose name merely ends in the word
 * keeps the generic presentation.
 */
export function isSubagentHandoffTool(toolName?: string): boolean {
  return bareToolName(toolName) === "subagenthandoff";
}

/**
 * The former explicit-termination built-in, matched on the exact bare name
 * for the same reason as the self-handoff built-in. Kept so persisted history
 * rows keep their localized identity.
 */
export function isSubagentTerminateTool(toolName?: string): boolean {
  return bareToolName(toolName) === "subagentterminate";
}
/**
 * The child-facing parent-conversation read, matched on the exact bare name
 * for the same reason as the self-handoff built-in: a provider namespace
 * (`functions.ReadParentConversation`) still reaches its own row, while a
 * plugin tool whose name merely ends in the word keeps the generic row.
 */
export function isReadParentConversationTool(toolName?: string): boolean {
  return bareToolName(toolName) === "readparentconversation";
}

/** The tool that STARTS a subagent (ADR 0062). The lifecycle tools of ADR 0089
 * (TaskWait/TaskList/TaskStop) drive an existing delegation and are not
 * delegation activity items themselves. */
export function isDelegationStartTool(toolName?: string): boolean {
  const bare = bareToolName(toolName);
  return bare === "task" || bare === "subagent";
}

/**
 * Which lifecycle tool this row is (ADR 0089), or `null` for the `Task` start
 * call and every non-delegation tool. The three lifecycle rows report on
 * subagents rather than doing workspace work, so the transcript presents them
 * as subagent rows rather than as generic tool calls (D268).
 */
export type DelegationLifecycleKind = "wait" | "list" | "stop";

export function delegationLifecycleKind(
  toolName?: string,
): DelegationLifecycleKind | null {
  switch (bareToolName(toolName)) {
    case "taskwait":
      return "wait";
    case "tasklist":
      return "list";
    case "taskstop":
      return "stop";
    default:
      return null;
  }
}

/**
 * The model steer tool (TaskSteer). It drives a running delegation like the
 * lifecycle tools do, but it is deliberately NOT a lifecycle kind: lifecycle
 * rows roll up rosters and chain state, while a steer row is a single queued
 * message into one live run. Matching it exactly (minus any provider
 * namespace) gives it the delegation presentation with its own identity.
 */
export function isTaskSteerTool(toolName?: string): boolean {
  return bareToolName(toolName) === "tasksteer";
}
 /**
  * A tool on an MCP server the user configured themselves. The name is the
  * plugin-SDK `userMcpToolName` contract (`mcp_<server>_<tool>`, server and
  * tool sanitized to `[A-Za-z0-9_]`), so the literal `mcp_` prefix — after an
  * optional `functions.` provider namespace, per the existing convention —
  * is the namespace boundary. A historical `mcp__` double underscore still
  * starts with `mcp_` and matches naturally. A name that merely contains
  * `mcp` elsewhere, and every `plugin_<id>_<server>_<tool>` name (generic
  * plugin tools and plugin-embedded MCP share that shape and cannot be
  * told apart here), are not user MCP. Presentation-only: `getToolAction`
  * keeps whatever the name derives to, and the sage tint wins by rule order.
  */
 export function isUserMcpToolName(toolName?: string): boolean {
   const raw = toolName || "";
   const name = raw.toLowerCase().startsWith("functions.")
     ? raw.slice("functions.".length)
     : raw;
   return name.startsWith("mcp_");
 }

/**
 * The exact names of the built-in tools that carry their own card. They are
 * matched exactly, minus any provider namespace, so a plugin tool that merely
 * sounds similar keeps the generic presentation.
 */
const EXACT_TOOL_ACTIONS: Record<string, ToolAction> = {
  skill: "skill",
  toolsearch: "toolSearch",
  enterplanmode: "mode",
  entergoalmode: "mode",
  submitplan: "mode",
  submitgoal: "mode",
  newcontext: "context",
  browserpreview: "browser",
  generateimages: "image",
  scheduledtasklist: "schedule",
  scheduledtaskcreate: "schedule",
  scheduledtaskupdate: "schedule",
  scheduledtaskdelete: "schedule",
  readparentconversation: "parentRead",
};

const ACTION_ALIASES: Partial<Record<ToolAction, readonly string[]>> = {
  fetch: ["websearch", "searchquery", "fetch", "http", "browser"],
  read: ["read", "readfile", "fileread"],
  list: ["glob", "list", "listfiles", "findfiles"],
  search: ["grep", "rg", "search", "searchfiles"],
  write: ["write", "writefile", "createfile"],
  edit: ["edit", "editfile", "applypatch", "patch"],
  fork: ["fork", "forkagent", "forktask", "forksession"],
  run: ["bash", "shell", "exec", "execcommand", "runcommand", "terminal"],
};

function normalizedToolName(toolName?: string): string {
  return (toolName || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function exactBuiltinAction(toolName?: string): ToolAction | null {
  const rawName = toolName || "";
  const name = rawName.toLowerCase().startsWith("functions.")
    ? rawName.slice("functions.".length)
    : rawName;
  if (name.includes(".")) return null;
  const normalized = normalizedToolName(name);
  if (isDelegationStartTool(name) || delegationLifecycleKind(name) || isTaskSteerTool(name)) {
    return "delegate";
  }
  const exact = EXACT_TOOL_ACTIONS[bareToolName(name)];
  if (exact) return exact;
  if (bareToolName(name) === "todowrite") return "todo";
  for (const [action, aliases] of Object.entries(ACTION_ALIASES) as [ToolAction, readonly string[]][]) {
    if (aliases.includes(normalized)) return action;
  }
  return null;
}

export function getToolAction(toolName?: string): ToolAction {
  const normalized = (toolName || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const matches = (aliases: string[]) =>
    aliases.some(
      (alias) => normalized === alias || normalized.endsWith(alias),
    );
  // Delegation (ADR 0062, ADR 0089) is matched on the exact name, minus any
  // provider namespace: a plugin tool called "CreateTask" is not a subagent
  // call and keeps its generic presentation. TaskSteer shares the delegation
  // presentation but is never a lifecycle kind, so it cannot pollute chains.
  if (isDelegationStartTool(toolName) || delegationLifecycleKind(toolName) || isTaskSteerTool(toolName)) {
    return "delegate";
  }
  const exact = EXACT_TOOL_ACTIONS[bareToolName(toolName)];
  if (exact) return exact;
  if (bareToolName(toolName) === "todowrite") return "todo";
  if (matches(["websearch", "searchquery", "fetch", "http", "browser"])) {
    return "fetch";
  }
  if (matches(["read", "readfile", "fileread"])) return "read";
  if (matches(["glob", "list", "listfiles", "findfiles"])) return "list";
  if (matches(["grep", "rg", "search", "searchfiles"])) return "search";
  if (matches(["write", "writefile", "createfile"])) return "write";
  if (matches(["edit", "editfile", "applypatch", "patch"])) return "edit";
  if (matches(["fork", "forkagent", "forktask", "forksession"])) return "fork";
  if (matches(["bash", "shell", "exec", "execcommand", "runcommand", "terminal"])) {
    return "run";
  }
  return "use";
}
export type ToolIdentityKey =
  | "chat.toolIdentityRead"
  | "chat.toolIdentityList"
  | "chat.toolIdentitySearch"
  | "chat.toolIdentityWrite"
  | "chat.toolIdentityEdit"
  | "chat.toolIdentityRun"
  | "chat.toolIdentityFetch"
  | "chat.toolIdentityFork"
  | "chat.toolIdentityTask"
  | "chat.toolIdentityTaskWait"
  | "chat.toolIdentityTaskList"
  | "chat.toolIdentityTaskStop"
  | "chat.toolIdentityTaskSteer"
  | "chat.toolIdentityTodo"
  | "chat.toolIdentitySkill"
  | "chat.toolIdentityToolSearch"
  | "chat.toolIdentityMode"
  | "chat.toolIdentityContext"
  | "chat.toolIdentityBrowser"
  | "chat.toolBrowser"
  | "chat.toolIdentityImage"
  | "chat.toolIdentitySchedule"
  | "chat.toolIdentityAskTool"
  | "chat.toolIdentitySubagentHandoff"
  | "chat.toolIdentitySubagentTerminate"
  | "chat.toolIdentityReadParentConversation";

const TOOL_IDENTITY_KEYS: Record<ToolAction, ToolIdentityKey | null> = {
  read: "chat.toolIdentityRead",
  list: "chat.toolIdentityList",
  search: "chat.toolIdentitySearch",
  write: "chat.toolIdentityWrite",
  edit: "chat.toolIdentityEdit",
  run: "chat.toolIdentityRun",
  fetch: "chat.toolIdentityFetch",
  fork: "chat.toolIdentityFork",
  delegate: "chat.toolIdentityTask",
  todo: "chat.toolIdentityTodo",
  use: null,
  skill: "chat.toolIdentitySkill",
  toolSearch: "chat.toolIdentityToolSearch",
  mode: "chat.toolIdentityMode",
  context: "chat.toolIdentityContext",
  browser: "chat.toolIdentityBrowser",
  image: "chat.toolIdentityImage",
  schedule: "chat.toolIdentitySchedule",
  parentRead: "chat.toolIdentityReadParentConversation",
};

/** Stable localized identity for recognized built-ins; unknown tools stay named by their provider. */
export function getToolIdentityKey(toolName?: string): ToolIdentityKey | null {
  const lifecycle = delegationLifecycleKind(toolName);
  if (lifecycle === "wait") return "chat.toolIdentityTaskWait";
  if (lifecycle === "list") return "chat.toolIdentityTaskList";
  if (lifecycle === "stop") return "chat.toolIdentityTaskStop";
  if (isTaskSteerTool(toolName)) return "chat.toolIdentityTaskSteer";
  // A question tool is not an action, so it only has an identity name: its
  // exact name reaches its own card and its history row must not print the
  // raw provider word.
  if (isAskToolName(toolName)) return "chat.toolIdentityAskTool";
  // The self-handoff built-in has no action of its own, so `use` would name it
  // from its protocol identifier, which reads as English words or the raw
  // provider word in every other language. Its identity is matched exactly, like
  // the question tool's, so a plugin tool that merely sounds similar keeps its
  // own name.
  if (isSubagentHandoffTool(toolName)) {
    return "chat.toolIdentitySubagentHandoff";
  }
  // The former explicit-termination built-in likewise has no action of its
  // own and is matched exactly, so its persisted history rows name it in the
  // session language instead of the formatted protocol identifier.
  if (isSubagentTerminateTool(toolName)) {
    return "chat.toolIdentitySubagentTerminate";
  }
  // The parent-conversation read likewise has no action of its own, so `use`
  // would name it from its protocol identifier; its exact-name identity keeps
  // the head in the session language.
  if (isReadParentConversationTool(toolName)) {
    return "chat.toolIdentityReadParentConversation";
  }
  // The shipped Browser plugin is an exact built-in for its displayed
  // identity only: its action stays `fetch` (globe icon, suffix behavior),
  // while its name reads as the catalog word, never the formatted protocol
  // name. Any other tool whose name merely ends in `Browser` keeps its own.
  // The literal is spelled out here to keep this leaf module free of runtime
  // imports; `browser-tool-presentation` owns the same value for the row body.
  if (toolName === "plugin_pi_browser_Browser") return "chat.toolBrowser";
  const action = exactBuiltinAction(toolName);
  return action ? TOOL_IDENTITY_KEYS[action] : null;
}

export function getToolDisplayName(toolName?: string) {
  const raw = (toolName || "").replace(/^plugin[_-]/i, "");
  const spaced = raw
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  if (!spaced) return "";
  return spaced.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * Renders a summarizable argument. A plain string is itself; a list of strings
 * is joined, because `TaskWait`/`TaskStop` summarize by their `delegationIds`
 * list (ADR 0089) and everything else summarizes by a scalar.
 */
function summaryText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.join(", ");
  }
  return "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstKeyValue(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): { key: string; text: string } | null {
  if (!record) return null;
  for (const key of keys) {
    const text = summaryText(record[key]).trim();
    if (text) return { key, text: summaryText(record[key]) };
  }
  return null;
}

/**
 * Which mode a mode tool changed, read from its own name (`EnterPlanMode`,
 * `SubmitGoal`): the arguments carry nothing that says it. A name that names
 * neither mode says nothing, and the row falls back to its action label.
 */
export function toolModeName(toolName?: string): string {
  const bare = bareToolName(toolName);
  if (bare.includes("goal")) return "Goal";
  if (bare.includes("plan")) return "Plan";
  return "";
}

/** `GenerateImages` carries its prompts inside `items[]`. */
function imageSummary(record: Record<string, unknown> | null): string {
  const items = Array.isArray(record?.items) ? record.items : [];
  const prompts = items
    .map((item) => asRecord(item)?.prompt)
    .filter((prompt): prompt is string => typeof prompt === "string" && !!prompt.trim());
  if (prompts.length === 0) return "";
  const first = compact(prompts[0], 160);
  return prompts.length > 1 ? `${first} (+${prompts.length - 1})` : first;
}

/**
 * The one honest scalar an unrecognized tool's arguments offer, so a plugin or
 * MCP call reads as a label instead of a serialized object. A bare number is
 * reported with its own key, because "3" alone explains nothing.
 */
function genericScalar(
  record: Record<string, unknown> | null,
): { key: string; text: string } | null {
  if (!record) return null;
  const preferred = firstKeyValue(record, GENERIC_SUMMARY_KEYS);
  if (preferred) return preferred;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string" && value.trim()) {
      return { key, text: value };
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "number" || typeof value === "boolean") {
      return { key, text: `${key}: ${String(value)}` };
    }
  }
  return null;
}

export type ToolSummarySpec = {
  /** The argument the collapsed row already shows, or `null`. */
  key: string | null;
  /** Single-line text for the collapsed row. A path stays whole. */
  text: string;
  /** The value is a filesystem path, so its middle may be omitted visually. */
  path: boolean;
};

/**
 * What one tool call says when it is collapsed. Every branch reads the tool's
 * own argument names; none of them falls back to stringifying the arguments,
 * because a serialized object is not a summary.
 */
export function toolSummarySpec(
  toolName: string | undefined,
  args: unknown,
): ToolSummarySpec {
  const action = getToolAction(toolName);
  const record = asRecord(args);
  const none: ToolSummarySpec = { key: null, text: "", path: false };

  // A question is Markdown and its wording belongs to the card, so the
  // collapsed row shows the optional `description` the model wrote for the call
  // — the same display-only label a Bash row shows. Without one the row keeps
  // its identity and its answered chip: the questions are never quoted as a
  // summary, and the ones it did not show are never counted into it.
  if (isAskToolName(toolName)) {
    const description = record?.description;
    if (typeof description !== "string") return none;
    const text = compact(description);
    if (!text) return none;
    return { key: "description", text, path: false };
  }

  // The parent read's only honest hint is the keyword it filtered by, read
  // from its own argument; without one the row keeps its identity and
  // states no hint, and a numeric offset/limit never poses as the summary.
  if (isReadParentConversationTool(toolName)) {
    // `summaryText` renders a keyword batch as its comma-joined keywords,
    // so a multi-keyword read heads with every keyword it searched.
    const text = compact(summaryText(record?.query));
    if (!text) return none;
    return { key: "query", text, path: false };
  }
  if (action === "todo" || action === "context") return none;
  if (action === "mode") return { key: null, text: toolModeName(toolName), path: false };
  if (action === "image") {
    return { key: null, text: imageSummary(record), path: false };
  }

  const found =
    action === "run" && record && summaryText(record.description).trim()
      ? { key: "description", text: summaryText(record.description) }
      : firstKeyValue(record, SUMMARY_KEYS[action]);
  if (found) {
    return {
      key: found.key,
      text: PATH_ARG_KEYS.has(found.key)
        ? summaryText(found.text).replace(/\s+/g, " ").trim()
        : compact(found.text),
      path: PATH_ARG_KEYS.has(found.key),
    };
  }

  if (action === "use") {
    const scalar = genericScalar(record);
    if (scalar) {
      return {
        key: scalar.key,
        text: PATH_ARG_KEYS.has(scalar.key) ? scalar.text.trim() : compact(scalar.text),
        path: PATH_ARG_KEYS.has(scalar.key),
      };
    }
    return { key: null, text: getToolDisplayName(toolName), path: false };
  }
  return none;
}

/**
 * Which argument the collapsed row summary is showing, so expanded detail
 * blocks can skip repeating it.
 */
export function getToolSummaryKey(
  toolName: string | undefined,
  args: unknown,
): string | null {
  return toolSummarySpec(toolName, args).key;
}

/** Whether the collapsed row is showing a filesystem path. */
export function isToolPathSummary(
  toolName: string | undefined,
  args: unknown,
): boolean {
  return toolSummarySpec(toolName, args).path;
}

/**
 * The whole argument the collapsed row summarizes, unwrapped and untrimmed.
 * The summary is squeezed onto one line to fit the row; a reader copying a
 * multi-line command out of the head needs it the way it was written (D226).
 * A run row always hands back its command, even when the row summarizes the
 * model's own `description` of it.
 */
export function getToolSummaryValue(
  toolName: string | undefined,
  args: unknown,
): string {
  const record = asRecord(args);
  if (!record) return "";
  if (getToolAction(toolName) === "run") {
    for (const key of ["command", "cmd"]) {
      const text = summaryText(record[key]);
      if (text.trim()) return text;
    }
    return "";
  }
  const key = getToolSummaryKey(toolName, args);
  return key ? summaryText(record[key]) : "";
}

export function getToolSummary(toolName: string | undefined, args: unknown) {
  return toolSummarySpec(toolName, args).text;
}

export function formatToolDuration(totalSeconds: number) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainingSeconds = seconds % 60;
  const parts: string[] = [];

  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (remainingSeconds > 0) parts.push(`${remainingSeconds}s`);
  if (parts.length === 0) parts.push("0s");

  return parts.join(" ");
}
