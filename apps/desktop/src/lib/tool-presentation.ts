import {
  LEGACY_PARENT_CONVERSATION_MAX_RESULT_CHARS,
  normalizeAskToolOption,
  PARENT_CONVERSATION_RESULT_MAX_BYTES,
  type AskToolOption,
  type ParentConversationFragment,
  type UiMessage,
} from "@pi-desktop/shared";
import {
  delegationLifecycleKind,
  getToolAction,
  getToolSummaryKey,
  isAskToolName,
  isSubagentHandoffTool,
  isReadParentConversationTool,
  isTaskSteerTool,
  type ToolAction,
} from "./tool-display";
import { editDiffFromMessage, reviewChangeFromMessage } from "./workspace-review";
import {
  browserFailureBlock,
  browserFailed,
  browserSuccessBlocks,
  isBrowserPluginTool,
} from "./browser-tool-presentation";
import {
  taskSteerFailed,
  taskSteerFailureBlock,
  taskSteerReceiptBlocks,
} from "./task-steer-presentation";
import { isWithinHighlightLimits } from "./render-content-limits";

/*
 * Structured presentation of one tool call (D192).
 *
 * Tool payloads are well-shaped — Read returns file content, Bash returns
 * stdout/stderr/exitCode, Grep returns path/line hits — so the transcript
 * renders them as content, terminal output, diffs and match lists instead of
 * dumping `JSON.stringify` into a <pre>. Everything here is pure and
 * label-free: blocks carry a semantic `role` and the React layer maps roles to
 * translated headings.
 *
 * Only genuinely unknown nested values (plugin tools returning objects) still
 * fall back to pretty-printed JSON.
 */

/** Beyond this, syntax highlighting costs more than it is worth on expand. */
/** Rendered list caps; the remainder is reported, never silently dropped. */
const MAX_LIST_ITEMS = 200;
const DIFF_CONTEXT_LINES = 2;
/** Longer single-line strings become their own block instead of a field row. */
const MAX_FIELD_VALUE = 120;
/** Internal review snapshots and per-call edit previews render as diffs, not fields. */
const HIDDEN_KEYS = new Set(["review", "editDiff"]);

export type ToolPresentationMessage = {
  role?: string;
  content?: string;
  toolName?: string;
  toolArgs?: unknown;
  toolResult?: unknown;
  toolStatus?: string;
  /** pi-ai's own error flag on the result envelope. */
  isError?: boolean;
  /**
   * The structured failure the runtime attached to the row, when it recorded
   * one. A call that ended without a result reports through this rather than
   * through a payload.
   */
  error?: { code?: string; message?: string } | null;
};

export type ToolChip =
  | { role: "exit" | "matches" | "files" | "replacements"; count: number }
  /** AskTool progress: answered out of every question asked; a skip is not answered. */
  | { role: "answered"; answered: number; total: number }
  /** Parent-read page size: messages this page returned, never a match total. */
  | { role: "parentMessages"; count: number }
  | { role: "truncated" | "scratch" | "external" }
  | { role: "lines"; text: string }
  | { role: "size"; text: string };

export type ToolBlockRole =
  | "content"
  | "written"
  | "command"
  | "stdout"
  | "stderr"
  | "diff"
  | "files"
  | "matches"
  | "details"
  | "output"
  | "input"
  | "notice"
  | "error";

export type ToolDiffLine = { type: "add" | "del" | "context"; text: string };
export type ToolMatchGroup = {
  path: string;
  lines: { line: number; text: string }[];
};
export type ToolFieldRow = { label: string; value: string };

type BlockBase = {
  role: ToolBlockRole;
  /** Raw key for generic payload entries; overrides the role heading. */
  label?: string;
  /**
   * An i18n key that names a semantic group (a roster outcome, task counters)
   * where the payload itself is not the label; the React layer translates it.
   */
  labelKey?: string;
};

export type ToolTodoItem = {
  content: string;
  status: string;
};

/**
 * The fields of a loaded skill document. Read from the tool's own text — the
 * `Skill` tool answers with the document, not with a result object.
 */
export type ToolSkillDocument = {
  name: string;
  id: string;
  location: string | null;
  references: string | null;
  body: string;
};

export type ToolBlock =
  | (BlockBase & {
      kind: "asktool";
      questions: {
        question: string;
        answers: string[] | null;
        /** Original choices, when the recorded payload still carries them. */
        options?: AskToolOption[];
      }[];
    })
  | (BlockBase & {
      kind: "code";
      text: string;
      lang: string;
      highlight: boolean;
      tone?: "error";
    })
  | (BlockBase & {
      kind: "diff";
      lines: ToolDiffLine[];
      hidden: number;
      copy: string;
    })
  | (BlockBase & { kind: "files"; paths: string[]; hidden: number })
  | (BlockBase & { kind: "matches"; groups: ToolMatchGroup[]; hidden: number })
  | (BlockBase & { kind: "fields"; rows: ToolFieldRow[] })
  | (BlockBase & {
      kind: "values";
      label: string;
      items: string[];
      hidden: number;
    })
  | (BlockBase & {
      kind: "terminal";
      command: string | null;
      stdout: string | null;
      stderr: string | null;
    })
  | (BlockBase & {
      kind: "todos";
      items: ToolTodoItem[];
      completed: number;
      total: number;
      cancelled: number;
      hidden: number;
      /**
       * What the host reported beside the write (a truncated item, a demoted
       * `in_progress`). They belong to the checklist they qualify, so the card
       * prints them under its rows instead of as a separate `Note` section.
       */
      warnings: string[];
    })
  | (BlockBase & {
      kind: "document";
      title: string;
      id: string;
      fields: ToolFieldRow[];
      body: string;
    })
  | (BlockBase & { kind: "raw"; text: string })
  | (BlockBase & {
       kind: "image";
       /** Data-URL source for the captured page shot. */
       src: string;
       /** Human-readable shot label (saved path or capture description). */
      alt: string;
      /** Bytes the block's copy control hands back (path or label, never pixels). */
      copy: string;
    })
  | (BlockBase & {
      kind: "parentMessages";
      messages: {
        role: "user" | "assistant";
        content: string;
        fragment?: ParentConversationFragment;
      }[];
      hasMore: boolean;
      hasMoreOlder: boolean;
      contentTruncated: boolean;
    })
  | (BlockBase & {
      kind: "empty";
      scope: "files" | "matches" | "parentMessages";
    })
  | (BlockBase & { kind: "note"; labelKey?: string; text: string; code?: string });

export type ToolPresentationOptions = {
  /** Drop the argument the collapsed row already shows as its summary. */
  hideSummaryArg?: boolean;
  /**
   * Drop a delegate's report from a `Task` body. The transcript nests the
   * delegate's own rows under the call, and its last answer row already is the
   * report, so showing both would print it twice (ADR 0062).
   */
  hideDelegateReport?: boolean;
  /**
   * A locale-aware name for a weekday index (`Monday = 0`, matching the host's
   * schedule schema). A bare number is not a schedule a reader can picture, so
   * the React layer supplies the name in the session language; without it the
   * schedule keeps the clock alone rather than printing a number.
   */
  weekdayName?: (weekday: number) => string;
  /**
   * The localized sentence a failed call states when it recorded no reason of
   * its own. Presentation stays label-free, so the React layer owns the
   * wording; a row that ends in error always supplies it, so a failed call's
   * disclosure never opens on an empty body.
   */
  failureNote?: (outcome: "failed" | "denied") => string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringAt(
  record: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

function numberAt(
  record: Record<string, unknown> | null,
  key: string,
): number | null {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Text blocks of a pi-ai tool result envelope, joined. */
function envelopeText(envelope: Record<string, unknown>): string | null {
  if (!Array.isArray(envelope.content)) return null;
  const parts = envelope.content.flatMap((block) => {
    const record = asRecord(block);
    return record?.type === "text" && typeof record.text === "string"
      ? [record.text]
      : [];
  });
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * The failure sentence an error envelope states in its text blocks.
 *
 * `details` holds what the tool returned; the text blocks hold what the model
 * read. On a failure those are not the same fact: a refusal explains itself in
 * the sentence (`The handoff is empty: …`) while `details` only records the
 * verdict (`accepted: false`), so the structured half cannot stand in for the
 * explanation. A text block that merely re-serializes `details` is that payload
 * again, not an explanation, so it is not a reason either.
 */
function envelopeFailureText(
  message: ToolPresentationMessage,
  details: Record<string, unknown> | null,
): string | null {
  const envelope = asRecord(message.toolResult);
  if (!envelope) return null;
  const text = envelopeText(envelope)?.trim() ?? "";
  if (text === "") return null;
  if (details && (text.startsWith("{") || text.startsWith("["))) {
    try {
      if (JSON.stringify(JSON.parse(text)) === JSON.stringify(details)) {
        return null;
      }
    } catch {
      // Prose that merely starts with a bracket is still an explanation.
    }
  }
  return text;
}

/**
 * The keys tools answer a refusal with: a false value is a verdict, not a
 * result, so it names no fact the failure sentence does not already state.
 */
const FAILURE_VERDICT_KEYS = new Set(["accepted", "success", "ok"]);

/**
 * Whether a failed call's whole structured half is the verdict it refused with.
 *
 * A refusal answers `{ accepted: false }` and explains itself in the text, so
 * the record is a restatement of "no" — the row's failure state and the sentence
 * beside it already say that, and printing the verdict as fields beside the
 * untouched JSON would only say it twice more. Only that exact shape qualifies:
 * a record carrying any other field holds a diagnostic the sentence cannot
 * replace, so it is preserved and rendered.
 */
function isBareFailureVerdict(details: Record<string, unknown> | null): boolean {
  if (!details) return false;
  const entries = Object.entries(details);
  return (
    entries.length > 0 &&
    entries.every(
      ([key, value]) => value === false && FAILURE_VERDICT_KEYS.has(key),
    )
  );
}

/**
 * A failed self-handoff row's body: exactly one failure sentence.
 *
 * A handoff is a protocol submission, so its record is the verdict the runtime
 * reached, not content. Extra diagnostics it may carry (`accepted: false`, a
 * reason code, the dropped draft) either restate or qualify the refusal the row
 * already shows, and a reader who expands the row is asking one thing: why it
 * was refused. The body is therefore that sentence alone — never fields, never
 * a raw dump — while the payload itself is left untouched for persistence. The
 * reason follows the ordinary failure precedence: the structured `error`, the
 * envelope's own sentence, the row's error message, then the renderer's
 * localized sentence saying none was reported.
 */
function handoffFailureBlock(
  message: ToolPresentationMessage,
  options: ToolPresentationOptions,
): ToolBlock[] {
  const details = asRecord(toolResultPayload(message));
  const structured = stringAt(details, "error");
  if (structured) {
    const code = stringAt(details, "code");
    return [
      {
        kind: "note",
        role: "error",
        text: structured,
        ...(code ? { code } : {}),
      },
    ];
  }
  const sentence = envelopeFailureText(message, details);
  if (sentence) return [{ kind: "note", role: "error", text: sentence }];
  const recorded = asRecord(message.error);
  const recordedText = stringAt(recorded, "message");
  const recordedCode = stringAt(recorded, "code");
  const text =
    recordedText ??
    options.failureNote?.(message.toolStatus === "denied" ? "denied" : "failed");
  if (!text) return [];
  return [
    {
      kind: "note",
      role: "error",
      text,
      ...(recordedCode ? { code: recordedCode } : {}),
    },
  ];
}

/**
 * Unwrap `{ content, details }` down to the single payload worth showing.
 * `details` holds the structured host result; the content blocks repeat it as
 * text for the model, so showing both would duplicate every byte.
 */
export function toolResultPayload(message: ToolPresentationMessage): unknown {
  const raw = message.toolResult;
  if (raw === undefined || raw === null || raw === "") {
    return message.content ? message.content : undefined;
  }
  if (typeof raw === "string") return raw;
  const envelope = asRecord(raw);
  if (!envelope) return raw;
  if (envelope.details !== undefined && envelope.details !== null) {
    return envelope.details;
  }
  return envelopeText(envelope) ?? envelope;
}

/**
 * A delegate's report. `toolResultPayload` prefers the `details` object, which
 * for `Task` holds only counters, so the report has to be read from the text
 * blocks of the raw envelope.
 */
function delegateReport(message: ToolPresentationMessage): string | null {
  const raw = message.toolResult;
  if (typeof raw === "string") return raw.trim() ? raw : null;
  const envelope = asRecord(raw);
  const text = envelope ? envelopeText(envelope) : null;
  return text && text.trim() ? text : null;
}

/** The envelope's own text, used for a lifecycle row's one-line summary. */
function envelopeTextOf(message: ToolPresentationMessage): string | null {
  const raw = message.toolResult;
  if (typeof raw === "string") return raw.trim() ? raw.trim() : null;
  const envelope = asRecord(raw);
  const text = envelope ? envelopeText(envelope) : null;
  return text && text.trim() ? text.trim() : null;
}

/**
 * A lifecycle row's roster as field rows: one line per subagent, named, with
 * its status and runtime. Without this the row falls back to a JSON dump of
 * `delegations[]`, which is the least readable part of a delegation (D268).
 *
 * `TaskStop` answers with three distinct outcomes — `stopped`, `stopPending`
 * (cancellation was requested but the worker never confirmed termination) and
 * `settled` (it had already finished) — and each keeps its own group. Merging
 * them would give a still-running worker the same roster as a stopped one,
 * which is a state the runtime never reports (D268).
 */
const ROSTER_GROUPS = [
  { key: "delegations", labelKey: "chat.toolBlockSubagents" },
  { key: "stopped", labelKey: "chat.subagentRosterStopped" },
  { key: "stopPending", labelKey: "chat.subagentRosterStopPending" },
  { key: "settled", labelKey: "chat.subagentRosterSettled" },
] as const;

function rosterRows(entries: unknown[]): ToolFieldRow[] {
  const rows: ToolFieldRow[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    const agent = typeof record.agent === "string" ? record.agent : "";
    const id = typeof record.delegationId === "string" ? record.delegationId : "";
    // An entry that names neither an agent nor a delegation would render as a
    // blank table row, which reads as a rendering fault rather than as data.
    if (!agent && !id) continue;
    const status = typeof record.status === "string" ? record.status : "";
    const startedAt = numberAt(record, "startedAt");
    const completedAt = numberAt(record, "completedAt");
    const seconds =
      startedAt !== null && completedAt !== null
        ? Math.max(0, Math.round((completedAt - startedAt) / 1000))
        : null;
    const turns = numberAt(record, "turns");
    const parts = [
      status,
      seconds !== null ? `${seconds}s` : null,
      turns !== null ? `${turns} turns` : null,
    ].filter((part): part is string => Boolean(part));
    rows.push({ label: agent || id, value: parts.join(" · ") });
  }
  return rows;
}

/** One readable table per roster group the result actually carries. */
function rosterBlocks(details: Record<string, unknown> | null): ToolBlock[] {
  if (!details) return [];
  const blocks: ToolBlock[] = [];
  for (const group of ROSTER_GROUPS) {
    const entries = details[group.key];
    if (!Array.isArray(entries)) continue;
    const rows = rosterRows(entries);
    if (rows.length === 0) continue;
    blocks.push({
      kind: "fields",
      role: "details",
      rows,
      labelKey: group.labelKey,
    });
  }
  return blocks;
}

/** Extension-derived Shiki tag; `resolveLang` normalizes it at render time. */
export function langForPath(path: string | null): string {
  if (!path) return "";
  const base = path.split(/[/\\]/).pop() ?? "";
  if (/^dockerfile/i.test(base)) return "dockerfile";
  if (/^makefile$/i.test(base)) return "makefile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = base.slice(dot + 1).toLowerCase();
  return ext.length <= 10 ? ext : "";
}

function codeBlock(
  role: ToolBlockRole,
  text: string,
  lang = "",
  extra?: { tone?: "error"; label?: string },
): ToolBlock {
  return {
    kind: "code",
    role,
    text,
    lang,
    highlight:
      lang !== "" &&
      isWithinHighlightLimits(text),
    ...(extra?.tone ? { tone: extra.tone } : {}),
    ...(extra?.label ? { label: extra.label } : {}),
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatReadLineRange(details: Record<string, unknown>): string | null {
  const offset = numberAt(details, "offset");
  const lineCount = numberAt(details, "lineCount");
  if (
    offset === null ||
    lineCount === null ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(lineCount) ||
    offset < 0 ||
    lineCount <= 0
  ) {
    return null;
  }
  const end = offset + lineCount;
  return Number.isSafeInteger(end)
    ? `${lineCount},L${offset + 1}-L${end}`
    : null;
}

/**
 * Minimal line diff used by review hunks and tests. Both sides are localized
 * snippets, so trimming the shared head/tail to a little context is enough to
 * make the actual replacement obvious.
 */
export function buildDiffLines(
  oldText: string,
  newText: string,
): ToolDiffLine[] {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  let head = 0;
  while (
    head < oldLines.length &&
    head < newLines.length &&
    oldLines[head] === newLines[head]
  ) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  ) {
    tail += 1;
  }
  const lines: ToolDiffLine[] = [];
  for (let i = Math.max(0, head - DIFF_CONTEXT_LINES); i < head; i += 1) {
    lines.push({ type: "context", text: oldLines[i] });
  }
  for (let i = head; i < oldLines.length - tail; i += 1) {
    lines.push({ type: "del", text: oldLines[i] });
  }
  for (let i = head; i < newLines.length - tail; i += 1) {
    lines.push({ type: "add", text: newLines[i] });
  }
  const tailStart = oldLines.length - tail;
  const tailEnd = Math.min(oldLines.length, tailStart + DIFF_CONTEXT_LINES);
  for (let i = tailStart; i < tailEnd; i += 1) {
    lines.push({ type: "context", text: oldLines[i] });
  }
  return lines;
}

function filesBlock(paths: string[], label?: string): ToolBlock | null {
  if (paths.length === 0) return null;
  return {
    kind: "files",
    role: "files",
    paths: paths.slice(0, MAX_LIST_ITEMS),
    hidden: Math.max(0, paths.length - MAX_LIST_ITEMS),
    ...(label ? { label } : {}),
  };
}

/**
 * An empty result is a result. The block carries no text of its own — the React
 * layer names the scope in the session language — so the payload's `count` and
 * `truncated` metadata never have to stand in for a body.
 */
function emptyBlock(
  scope: "files" | "matches" | "parentMessages",
): ToolBlock {
  return { kind: "empty", role: "notice", scope };
}

/** Group Grep hits by file so repeated paths collapse into one heading. */
function matchesBlock(hits: unknown[]): ToolBlock | null {
  const groups: ToolMatchGroup[] = [];
  let total = 0;
  let hidden = 0;
  for (const hit of hits) {
    const record = asRecord(hit);
    const path = stringAt(record, "path", "file");
    const line = numberAt(record, "line");
    if (!path || line === null) continue;
    if (total >= MAX_LIST_ITEMS) {
      hidden += 1;
      continue;
    }
    total += 1;
    const text = typeof record?.text === "string" ? record.text : "";
    const last = groups[groups.length - 1];
    if (last && last.path === path) last.lines.push({ line, text });
    else groups.push({ path, lines: [{ line, text }] });
  }
  return groups.length > 0
    ? { kind: "matches", role: "matches", groups, hidden }
    : null;
}

function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as string[])
    : null;
}

/** Grep's `count` output mode: one row per file, `path` → number of hits. */
function countsBlock(value: unknown): ToolBlock | null {
  if (!Array.isArray(value)) return null;
  const rows: ToolFieldRow[] = [];
  for (const entry of value.slice(0, MAX_LIST_ITEMS)) {
    const record = asRecord(entry);
    const path = stringAt(record, "path", "file");
    const count = numberAt(record, "count");
    if (!path || count === null) continue;
    rows.push({ label: path, value: String(count) });
  }
  return rows.length > 0 ? { kind: "fields", role: "matches", rows } : null;
}

/** A labeled list of scalar names (activated tools, scheduled task ids). */
function valuesBlock(
  label: string,
  items: unknown,
  role: ToolBlockRole = "details",
): ToolBlock | null {
  const names = stringArray(items);
  if (!names) return null;
  const visible = names.filter((item) => item.trim() !== "");
  if (visible.length === 0) return null;
  return {
    kind: "values",
    role,
    label,
    items: visible.slice(0, MAX_LIST_ITEMS),
    hidden: Math.max(0, visible.length - MAX_LIST_ITEMS),
  };
}

const TODO_STATUSES = new Set([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
]);
/** The TodoWrite schema caps the list at 50 items. */
const MAX_TODO_ITEMS = 50;

/**
 * The checklist a `TodoWrite` call committed.
 *
 * A successful host result carries the normalized list it stored as `todos`, so
 * the rows show what the session holds — after trimming, truncation and the
 * single-active-item demotion — and not a list the call asked for that the host
 * then changed. An empty committed list is a real state (the session's checklist
 * was cleared), so it still produces a body the row's disclosure can point at.
 *
 * A row persisted before the result carried that field falls back to its own
 * `todos` argument; the session's current snapshot is never consulted, because a
 * later write must not rewrite an earlier card.
 */
function todosBlock(
  args: Record<string, unknown> | null,
  details: Record<string, unknown> | null,
): Extract<ToolBlock, { kind: "todos" }> | null {
  const committed = Array.isArray(details?.todos) ? details.todos : null;
  const raw = committed ?? (Array.isArray(args?.todos) ? args.todos : null);
  if (!raw) return null;
  const items: ToolTodoItem[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    const content =
      typeof record?.content === "string" ? record.content.trim() : "";
    const status = typeof record?.status === "string" ? record.status : "";
    if (!content || !TODO_STATUSES.has(status)) continue;
    items.push({ content, status });
  }
  // An argument the schema cannot describe is left to the generic fallback; a
  // committed empty list is not that case, it is the checklist being cleared.
  if (items.length === 0 && raw.length > 0) return null;
  const summary = asRecord(details?.summary);
  const countOf = (status: string) =>
    items.filter((item) => item.status === status).length;
  const cancelled = numberAt(summary, "cancelled") ?? countOf("cancelled");
  return {
    kind: "todos",
    role: "details",
    // The checklist names itself through its progress row, so this key never
    // heads a card: it stays the block's translated name for whatever reads the
    // block data, not the label of a copy control.
    labelKey: "chat.toolBlockChecklist",
    items: items.slice(0, MAX_TODO_ITEMS),
    completed: numberAt(summary, "completed") ?? countOf("completed"),
    // A cancelled item is neither completed nor outstanding, which is how the
    // host counts the total too.
    total: numberAt(summary, "total") ?? items.length - cancelled,
    cancelled,
    hidden: Math.max(0, items.length - MAX_TODO_ITEMS),
    warnings: stringArray(details?.warnings) ?? [],
  };
}

const SKILL_TITLE_LINE = /^#\s*Skill:\s*(.*?)\s*\(([^()]+)\)\s*$/;
const SKILL_LOCATION_LINE = /^Location:\s*(.+?)\s*$/;
const SKILL_REFERENCES_LINE = /^References are relative to\s+(.+?)\.?\s*$/;

/**
 * The document a `Skill` call loaded. The tool answers with the skill's own
 * Markdown — a heading naming it, where it was loaded from, and the body — so
 * the card reads those fields instead of printing the text as one raw blob.
 */
export function parseSkillDocument(text: string): ToolSkillDocument | null {
  const lines = text.split("\n");
  const title = lines[0]?.match(SKILL_TITLE_LINE);
  if (!title) return null;
  let location: string | null = null;
  let references: string | null = null;
  let bodyStart = 1;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    const foundLocation = line.match(SKILL_LOCATION_LINE);
    if (foundLocation) {
      location = foundLocation[1];
      bodyStart = index + 1;
      continue;
    }
    const foundReferences = line.match(SKILL_REFERENCES_LINE);
    if (foundReferences) {
      references = foundReferences[1];
      bodyStart = index + 1;
      continue;
    }
    bodyStart = line.trim() === "" ? index + 1 : index;
    break;
  }
  return {
    name: title[1],
    id: title[2],
    location,
    references,
    body: lines.slice(bodyStart).join("\n").trim(),
  };
}

/** The schedule's own numeric day list; the host schema stores integers. */
function numberArray(value: unknown): number[] | null {
  return Array.isArray(value) &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
    ? (value as number[])
    : null;
}

/**
 * One automation's schedule as a single readable line. A weekly day is named
 * through `weekdayName`, never printed as its index: the host schema numbers
 * days from Monday = 0, so `09:00 · 1` would tell a reader nothing. Without a
 * formatter the line keeps the clock alone rather than falling back to a
 * number, and a non-weekly cadence has no day to name.
 */
function scheduleText(
  value: unknown,
  cadence: string | null,
  weekdayName?: (weekday: number) => string,
): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const interval = numberAt(record, "intervalMinutes");
  if (interval !== null) return `every ${interval}m`;
  const hour = numberAt(record, "hour");
  const minute = numberAt(record, "minute");
  if (hour === null || minute === null) return null;
  const clock = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  if (cadence !== "weekly" || !weekdayName) return clock;
  const legacy = numberAt(record, "weekday");
  const days = numberArray(record.weekdays) ?? (legacy === null ? [] : [legacy]);
  const names = days
    .map((day) => weekdayName(day))
    .filter((name) => name.trim() !== "");
  return names.length > 0 ? `${clock} · ${names.join(", ")}` : clock;
}

/**
 * `ScheduledTaskList` answers with a list of automations and `Create`/`Update`
 * with one; each row names the automation and its cadence instead of
 * stringifying the task objects.
 */
function scheduledTaskRows(
  label: string,
  value: unknown,
  weekdayName?: (weekday: number) => string,
): ToolBlock | null {
  const entries = Array.isArray(value) ? value : [value];
  const rows: ToolFieldRow[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    const title = stringAt(record, "title");
    const id = stringAt(record, "id");
    if (!title && !id) continue;
    const cadence = stringAt(record, "cadence");
    const parts = [
      cadence,
      scheduleText(record.schedule, cadence, weekdayName),
      typeof record.enabled === "boolean"
        ? record.enabled
          ? "enabled"
          : "paused"
        : null,
    ].filter((part): part is string => Boolean(part));
    rows.push({
      label: title ?? id ?? label,
      value: parts.join(" · ") || id || "",
    });
  }
  return rows.length > 0
    ? { kind: "fields", role: "details", rows, labelKey: "chat.toolScheduledTask" }
    : null;
}

/** The untouched payload is offered, not printed: bound what that can cost. */
const MAX_RAW_CHARS = 20_000;

/**
 * Exact UTF-8 byte length of a string, counted without materializing an
 * encoded copy. Lone surrogates count as the replacement character's 3
 * bytes, matching `TextEncoder`, so an anomalous payload cannot sneak
 * past the v2 byte budget through unpaired halves.
 */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > PARENT_CONVERSATION_RESULT_MAX_BYTES) return bytes;
  }
  return bytes;
}

/**
 * Whether `text` may be shown verbatim as the degraded remainder of a
 * parent read, under the bound of the contract the envelope itself
 * declares: a v2 envelope under the shared byte budget, anything else
 * under the legacy character cap (so legal CJK v1 history, whose UTF-8
 * bytes exceed the v2 budget, stays diagnosable). Beyond its bound the
 * text is withheld with a visible note.
 */
function parentTextWithinBound(text: string): boolean {
  // The bound follows the envelope's own declared contract when it can be
  // read; unparseable or version-less text falls under the legacy cap, so
  // a merely long ASCII legacy envelope is still withheld as before.
  try {
    const parsed = asRecord(JSON.parse(text));
    if (parsed?.formatVersion === 2) {
      return utf8ByteLength(text) <= PARENT_CONVERSATION_RESULT_MAX_BYTES;
    }
  } catch {
    // Not JSON: the legacy character bound below decides.
  }
  return text.length <= LEGACY_PARENT_CONVERSATION_MAX_RESULT_CHARS;
}

/** A string list is a path list only when its entries look like paths. */
function looksLikePath(value: string): boolean {
  return (
    value.includes("/") ||
    value.includes("\\") ||
    /\.[a-z0-9]{1,10}$/i.test(value)
  );
}

/** Attach the raw payload as its own explicit disclosure, when it fits. */
function withRawBlock(blocks: ToolBlock[], payload: unknown): ToolBlock[] {
  const text = safeJson(payload);
  if (!text || text === "{}" || text.length > MAX_RAW_CHARS) return blocks;
  return [...blocks, { kind: "raw", role: "details", text }];
}

/**
 * Readable rendering for payloads with no per-tool mapping (plugin tools, MCP
 * results): scalars become field rows, long or multi-line strings become their
 * own labeled block, and only nested objects keep a JSON body.
 */
function recordBlocks(
  record: Record<string, unknown>,
  role: ToolBlockRole,
  options: { labelKey?: string } = {},
): ToolBlock[] {
  const rows: ToolFieldRow[] = [];
  const extra: ToolBlock[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null || HIDDEN_KEYS.has(key)) continue;
    if (typeof value === "string") {
      if (value === "") continue;
      if (value.includes("\n") || value.length > MAX_FIELD_VALUE) {
        extra.push(codeBlock(role, value, langForPath(key), { label: key }));
      } else {
        rows.push({ label: key, value });
      }
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      rows.push({ label: key, value: String(value) });
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      const strings = stringArray(value);
      if (strings) {
        // A list of names is not a list of files: only entries that look like
        // paths earn the previewable file list, so a plugin's `["deploy",
        // "rollback"]` reads as values instead of as two unopenable files.
        const block = strings.every(looksLikePath)
          ? filesBlock(strings, key)
          : valuesBlock(key, strings, role);
        if (block) extra.push(block);
        continue;
      }
      const grouped = matchesBlock(value);
      if (grouped) {
        extra.push(grouped);
        continue;
      }
    }
    extra.push(codeBlock(role, safeJson(value), "json", { label: key }));
  }
  return rows.length > 0
    ? [
        {
          kind: "fields",
          role,
          rows,
          ...(options.labelKey ? { labelKey: options.labelKey } : {}),
        },
        ...extra,
      ]
    : extra;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * The messages a `ReadParentConversation` page returned, read strictly from
 * the envelope's content text. `toolResultPayload` prefers `details`, which
 * for this tool holds only five counters, so — like a delegate report — the
 * real payload has to come from the text blocks. A page qualifies only when
 * every field the reader is asked to trust is present and self-consistent:
 * the message list, its size, and the two paging flags. Anything else
 * (broken JSON, a counter describing no list, a role the producer never
 * emits, non-string content) returns `null` and the row degrades to the
 * ordinary fields/raw/error presentation rather than inventing a
 * conversation. A failed call never qualifies, whatever its text says.
 */
type ParentConversationPage = {
  messages: {
    role: "user" | "assistant";
    content: string;
    fragment?: ParentConversationFragment;
  }[];
  hasMore: boolean;
  /**
   * Whether `hasMore` reaches older matching messages rather than only
   * the tail of the message this page fragmented. A historical page has
   * no fragment, so its `hasMore` always means older messages; a v2
   * fragment page that ends mid-message means only the continuation.
   */
  hasMoreOlder: boolean;
  contentTruncated: boolean;
};

function safeIntegerAt(record: Record<string, unknown> | null, key: string): number | null {
  const value = numberAt(record, key);
  return value !== null && Number.isSafeInteger(value) ? value : null;
}

function parentConversationPage(
  message: ToolPresentationMessage,
): ParentConversationPage | null {
  if (!isReadParentConversationTool(message.toolName)) return null;
  if (resultFailed(message)) return null;
  const text = envelopeTextOf(message);
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const body = asRecord(parsed);
  if (!body || !Array.isArray(body.messages)) return null;
  // The size bound follows the declared contract, checked before any
  // field is trusted: v2 whole payloads fit the shared UTF-8 byte budget,
  // historical payloads without a version fit the legacy JS-char cap, and
  // any other version is never a trusted page.
  const version = body.formatVersion;
  const isV2 = version === 2;
  if (version !== undefined && !isV2) return null;
  if (isV2) {
    if (utf8ByteLength(text) > PARENT_CONVERSATION_RESULT_MAX_BYTES) return null;
  } else if (text.length > LEGACY_PARENT_CONVERSATION_MAX_RESULT_CHARS) {
    return null;
  }
  const returned = safeIntegerAt(body, "returned");
  if (returned === null || returned < 0 || returned !== body.messages.length) {
    return null;
  }
  if (typeof body.hasMore !== "boolean" || typeof body.contentTruncated !== "boolean") {
    return null;
  }
  const offset = safeIntegerAt(body, "offset");
  const limit = safeIntegerAt(body, "limit");
  if (offset === null || limit === null || offset < 0 || limit < 0) return null;
  const messages: ParentConversationPage["messages"] = [];
  for (const entry of body.messages) {
    const record = asRecord(entry);
    if (!record) return null;
    if (record.role !== "user" && record.role !== "assistant") return null;
    if (typeof record.content !== "string") return null;
    if (record.fragment === undefined) {
      messages.push({ role: record.role, content: record.content });
      continue;
    }
    // A fragment is a v2-only shape: present, code-point safe, and its
    // UTF-16 span exactly covers the content that came with it.
    if (!isV2) return null;
    const fragment = asRecord(record.fragment);
    if (!fragment) return null;
    const start = safeIntegerAt(fragment, "start");
    const end = safeIntegerAt(fragment, "end");
    const total = safeIntegerAt(fragment, "total");
    if (
      start === null ||
      end === null ||
      total === null ||
      start < 0 ||
      end < start ||
      end > total ||
      end - start !== record.content.length ||
      // The returned slice itself must not begin with a lone low
      // surrogate or end with a lone high surrogate: either would mean
      // the producer cut through a code point.
      (record.content.length > 0 &&
        (isLowSurrogate(record.content.charCodeAt(0)) ||
          isHighSurrogate(record.content.charCodeAt(record.content.length - 1))))
    ) {
      return null;
    }
    messages.push({
      role: record.role,
      content: record.content,
      fragment: { start, end, total },
    });
  }
  if (isV2) {
    if (
      body.truncated !== false ||
      body.contentTruncated !== false ||
      typeof body.note !== "string" ||
      !(
        body.nextOffset === null ||
        (Number.isSafeInteger(body.nextOffset) &&
          typeof body.nextOffset === "number" &&
          body.nextOffset >= 0)
      )
    ) {
      return null;
    }
    const hasCursor = typeof body.nextCursor === "string" && body.nextCursor.length > 0;
    if (body.hasMore !== hasCursor) return null;
    if (body.nextCursor !== null && !hasCursor) return null;
    const fragmented = messages.filter((entry) => entry.fragment !== undefined);
    if (fragmented.length > 0 && messages.length !== 1) return null;
    const fragment = fragmented[0]?.fragment;
    if (fragment) {
      if (fragment.end < fragment.total && body.nextOffset !== null) return null;
      if (fragment.end === fragment.total && body.hasMore && body.nextOffset !== offset + 1) {
        return null;
      }
    } else if (body.hasMore && body.nextOffset !== offset + returned) {
      return null;
    }
  }
  const only = messages[0];
  const fragmentUnfinished =
    messages.length === 1 && only?.fragment !== undefined && only.fragment.end < only.fragment.total;
  return {
    messages,
    hasMore: body.hasMore,
    hasMoreOlder: fragmentUnfinished ? false : body.hasMore,
    contentTruncated: body.contentTruncated,
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * The diagnosable remainder of a parent read whose envelope is not a strictly
 * valid page: the returned text exactly as sent, under a heading that says it
 * could not be read as a page. It stays plain text - no role is inferred from
 * it, so a profiled, truncated, or forged payload can be inspected without
 * being dressed up as a conversation. Past the same bound the text is
 * withheld with the visible omitted note instead of vanishing.
 */
function parentEnvelopeRemainder(
  message: ToolPresentationMessage,
): ToolBlock[] {
  if (!isReadParentConversationTool(message.toolName)) return [];
  if (resultFailed(message)) return [];
  const text = envelopeTextOf(message);
  if (text === null || text.trim() === "") return [];
  const head: ToolBlock[] = [
    {
      kind: "note",
      role: "notice",
      labelKey: "chat.toolParentUnparsed",
      text: "",
    },
  ];
  if (!parentTextWithinBound(text)) {
    return [
      ...head,
      {
        kind: "note",
        role: "notice",
        labelKey: "chat.toolParentRawOmitted",
        text: "",
      },
    ];
  }
  return [
    ...head,
    {
      kind: "code",
      role: "details",
      labelKey: "chat.toolParentUnparsed",
      text,
      lang: "",
      highlight: false,
    },
  ];
}

/**
 * A valid parent-read page as its own body, on the same terms as the other
 * content tools (Read, Grep, Skill): the messages in return order under
 * their role labels - or the empty-match sentence alone - with the paging
 * and content-truncation facts stated inside the block. No raw disclosure
 * and no input fields follow it: the head already carries the query and
 * the returned count, and re-printing the payload would only restate the
 * conversation at lower fidelity. `hasMore` and `contentTruncated` stay
 * distinct facts here - the producer's combined `truncated` is never
 * read as either.
 */
function parentConversationBlocks(
  page: ParentConversationPage,
): ToolBlock[] {
  if (page.messages.length === 0) {
    return [emptyBlock("parentMessages")];
  }
  return [
    {
      kind: "parentMessages",
      role: "content",
      labelKey: "chat.toolParentMessagesTitle",
      messages: page.messages,
      hasMore: page.hasMore,
      hasMoreOlder: page.hasMoreOlder,
      contentTruncated: page.contentTruncated,
    },
  ];
}

function askToolResultBlock(
  message: ToolPresentationMessage,
): Extract<ToolBlock, { kind: "asktool" }> | null {
  const details = asRecord(toolResultPayload(message));
  const rawQuestions = details?.questions;
  const rawAnswers = details?.answers;
  if (
    !Array.isArray(rawQuestions) ||
    rawQuestions.length === 0 ||
    !Array.isArray(rawAnswers) ||
    rawQuestions.length !== rawAnswers.length
  ) {
    return null;
  }

  const questions: Array<{
    question: string;
    answers: string[] | null;
    options?: AskToolOption[];
  }> = [];
  for (let index = 0; index < rawQuestions.length; index += 1) {
    const rawQuestion = asRecord(rawQuestions[index]);
    const question = stringAt(rawQuestion, "question");
    const answer = rawAnswers[index];
    if (
      question === null ||
      !(answer === null ||
        (Array.isArray(answer) && answer.every((value) => typeof value === "string")))
    ) {
      return null;
    }
    // Old or preview-truncated sessions may have no options at all. Keep the
    // history honest: only well-formed choices are carried into the renderer.
    const rawOptions = rawQuestion?.options;
    const options = Array.isArray(rawOptions)
      ? rawOptions
          .map(normalizeAskToolOption)
          .filter((option): option is AskToolOption => option !== undefined)
      : [];
    questions.push({
      question,
      answers: answer === null || answer.length === 0 ? null : [...answer],
      ...(options.length > 0 ? { options } : {}),
    });
  }

  return { kind: "asktool", role: "details", questions };
}

/**
 * Whether the call failed, whichever half recorded it. The live runtime writes
 * `toolStatus` and `isError` together, but an imported transcript may carry
 * only the envelope's own `isError` flag, and a denied call reports through
 * `toolStatus` alone. Both mean the same thing to a reader: this is an error,
 * not the payload it was supposed to deliver.
 */
function resultFailed(message: ToolPresentationMessage): boolean {
  if (message.toolStatus === "error" || message.toolStatus === "denied") {
    return true;
  }
  if (message.isError === true) return true;
  return asRecord(message.toolResult)?.isError === true;
}

/**
 * The Run row describes the tool invocation lifecycle. A numeric shell exit
 * code means Bash returned normally, even when the command itself failed; the
 * exit chip carries that command outcome. Explicit error envelopes and results
 * without an exit code still describe an invocation failure.
 */
export function runOutcome(
  message: ToolPresentationMessage,
): "running" | "denied" | "failed" | "ok" | "unknown" {
  // Preparing and running are both in flight: the call has not returned, so it
  // is never "ok" or "unknown" before it actually runs.
  if (message.toolStatus === "preparing") return "running";
  if (message.toolStatus === "running") return "running";
  if (message.toolStatus === "denied") return "denied";
  const details = asRecord(toolResultPayload(message));
  if (
    details?.isError === true ||
    typeof details?.error === "string" ||
    typeof details?.errorCode === "string"
  ) {
    return "failed";
  }
  if (details && numberAt(details, "exitCode") !== null) return "ok";
  if (message.isError === true) return "failed";
  if (message.toolStatus === "error") return "failed";
  if (message.toolStatus === "success") return "ok";
  return "unknown";
}

/** Cheap outcome badges for the collapsed row: no stringify, property reads. */
export function toolResultChips(message: ToolPresentationMessage): ToolChip[] {
  const details = asRecord(toolResultPayload(message));
  // A parent read states only the size of the page it actually returned,
  // read from the same strict payload its body renders. `details` alone
  // never earns a chip, and the combined `truncated` flag never becomes a
  // generic truncation badge for this tool.
  if (isReadParentConversationTool(message.toolName)) {
    const page = parentConversationPage(message);
    return page ? [{ role: "parentMessages", count: page.messages.length }] : [];
  }
  const action = getToolAction(message.toolName);
  if (!details) return [];
  const chips: ToolChip[] = [];
  // An asktool history row states how far its questions were answered without
  // the reader expanding it. The card's own reading of the result decides the
  // count, so the badge and the body can never disagree. The denominator is
  // every question asked; a skipped question keeps its place in that total but
  // is not counted as answered.
  const history = isAskToolName(message.toolName)
    ? askToolResultBlock(message)
    : null;
  if (history) {
    chips.push({
      role: "answered",
      answered: history.questions.filter((entry) => entry.answers !== null)
        .length,
      total: history.questions.length,
    });
  }
  const exitCode = numberAt(details, "exitCode");
  // A successful exit is already implied by the row status; only failures earn
  // a badge.
  if (exitCode !== null && exitCode !== 0) {
    chips.push({ role: "exit", count: exitCode });
  }
  const count = numberAt(details, "count");
  const counted =
    Array.isArray(details.matches) ||
    Array.isArray(details.files) ||
    Array.isArray(details.counts);
  if (count !== null && counted) {
    chips.push({ role: action === "list" ? "files" : "matches", count });
  }
  const replacements = numberAt(details, "replacements");
  if (replacements !== null && replacements > 0) {
    chips.push({ role: "replacements", count: replacements });
  }
  if (action === "read") {
    const lineRange = formatReadLineRange(details);
    if (lineRange !== null) chips.push({ role: "lines", text: lineRange });
  } else {
    const bytes = numberAt(details, "bytes") ?? numberAt(details, "fileBytes");
    if (bytes !== null) chips.push({ role: "size", text: formatBytes(bytes) });
  }
  if (details.truncated === true) chips.push({ role: "truncated" });
  if (details.root === "scratch") chips.push({ role: "scratch" });
  if (details.root === "external") chips.push({ role: "external" });
  return chips;
}
/**
 * The chips the collapsed `ToolRow` head prints: the producer's counts, kept
 * whole, without the directory the change belongs to. A collapsed row names
 * its file and states its outcome; where that file lives stays in the result
 * payload (`details.root`), the row's preview target and its file menu, so no
 * second row and no badge restate it in the head.
 */
export function headerToolChips(message: ToolPresentationMessage): ToolChip[] {
  return toolResultChips(message).filter(
    (chip) => chip.role !== "scratch" && chip.role !== "external",
  );
}

/**
 * Whether the row has anything to expand. Kept property-read cheap: streaming
 * replaces the message object on every tick, and collapsed rows only need to
 * know whether the caret should show.
 */
export function hasToolDetails(message: ToolPresentationMessage): boolean {
  const payload = toolResultPayload(message);
  if (typeof payload === "string") {
    if (payload !== "") return true;
  } else if (payload !== undefined) {
    const record = asRecord(payload);
    if (!record || Object.keys(record).length > 0) return true;
  }
  const args = asRecord(message.toolArgs);
  if (args) return Object.keys(args).length > 0;
  if (message.toolArgs !== undefined) return true;
  // A failed call with neither arguments nor a result still states the failure
  // it recorded, so that disclosure has something to open on.
  return (
    resultFailed(message) &&
    stringAt(asRecord(message.error), "message") !== null
  );
}

function resultBlocks(
  action: ToolAction,
  message: ToolPresentationMessage,
  args: Record<string, unknown> | null,
  payload: unknown,
  options: ToolPresentationOptions = {},
): ToolBlock[] {
  const details = asRecord(payload);
  const blocks: ToolBlock[] = [];
  /**
   * Set once a mapping has said everything there is to say about the result, so
   * an empty body is read as "it printed nothing" rather than as a payload the
   * generic fallback still has to render (D226).
   */
  let mapped = false;
  const error = stringAt(details, "error");
  /**
   * A failed call's own sentence about why it failed, when the structured half
   * does not restate it. It leads whatever body the result resolves to; a
   * mapping that prints the same sentence drops it below, so nothing is said
   * twice.
   */
  let failureNote: Extract<ToolBlock, { kind: "note" }> | null = null;
  if (error) {
    const code = stringAt(details, "code");
    blocks.push({
      kind: "note",
      role: "error",
      text: error,
      ...(code ? { code } : {}),
    });
  } else if (resultFailed(message)) {
    const reason = envelopeFailureText(message, details);
    if (reason) failureNote = { kind: "note", role: "error", text: reason };
  }

  switch (action) {
    case "read": {
      // A present-but-empty `content` is an empty file, not a missing body.
      const content =
        details && typeof details.content === "string" ? details.content : null;
      if (content !== null) {
        const path = stringAt(details, "path") ?? stringAt(args, "path");
        blocks.push(codeBlock("content", content, langForPath(path)));
        mapped = true;
      } else if (resultFailed(message)) {
        mapped = true;
      }
      break;
    }
    case "write": {
      const content = typeof args?.content === "string" ? args.content : null;
      if (content !== null) {
        const path = stringAt(args, "path") ?? stringAt(details, "path");
        blocks.push(codeBlock("written", content, langForPath(path)));
        mapped = true;
      } else if (resultFailed(message)) {
        mapped = true;
      }
      break;
    }
    case "edit": {
      const ops = stringAt(args, "ops");
      // An edit with line evidence owns its diff: a durable workspace review
      // or the per-call preview scratch and approved external edits carry.
      // Only edits without either need the model's stated ops.
      const reviewed =
        reviewChangeFromMessage(message as unknown as UiMessage) !== null ||
        editDiffFromMessage(message as unknown as UiMessage) !== null;
      if (ops !== null && !reviewed) {
        blocks.push(codeBlock("input", ops));
      }
      const warnings = stringArray(details?.warnings);
      if (warnings) {
        for (const warning of warnings) {
          blocks.push({ kind: "note", role: "notice", text: warning });
        }
      }
      // The mutation mapping has said its whole say: an evidenced change is
      // the diff the row hosts, an unevidenced edit is its ops. The record's
      // own `path`/`root`/`tag`/`deleted`/`ops` fields restate that at lower
      // fidelity, so an empty body here is an answer rather than a payload
      // the generic fallback still has to render (D226).
      mapped = reviewed || ops !== null || resultFailed(message);
      break;
    }
    case "run": {
      const command = stringAt(args, "command", "cmd");
      // Bash progress updates use `details.output`; the completed result uses
      // `details.stdout`. A present-but-empty stdout still means the command
      // printed nothing, so it suppresses a stale progress snapshot rather than
      // falling back to `output`; an empty channel is then omitted from the
      // terminal, because an empty pane says less than no pane at all.
      const stdout =
        typeof details?.stdout === "string"
          ? details.stdout
          : stringAt(details, "output");
      // A run row's body is a terminal (D226 follow-up): the command it ran,
      // then what the command printed. The head still copies the whole command
      // and states the outcome; these panes are what the reader expanded for.
      blocks.push({
        kind: "terminal",
        role: "command",
        command,
        stdout: stdout ? stdout : null,
        stderr: stringAt(details, "stderr"),
      });
      mapped = true;
      break;
    }
    case "list": {
      const paths = stringArray(details?.matches) ?? stringArray(details?.files);
      if (paths) {
        // An empty list is the answer to the pattern, so it has to be stated:
        // the payload's `count`/`truncated` fields are not a body.
        blocks.push(filesBlock(paths) ?? emptyBlock("files"));
        mapped = true;
      } else if (resultFailed(message)) {
        mapped = true;
      }
      break;
    }
    case "search": {
      const hits = details?.matches;
      // `outputMode` decides the shape: content → path/line hits,
      // filesWithMatches → a path list, count → hits per file.
      const block = Array.isArray(hits) ? matchesBlock(hits) : null;
      const paths = block ? null : stringArray(details?.files);
      const grouped = block ?? (paths ? filesBlock(paths) : null);
      const resolved = grouped ?? countsBlock(details?.counts);
      if (resolved) {
        blocks.push(resolved);
        mapped = true;
      } else if (
        Array.isArray(hits) ||
        paths !== null ||
        Array.isArray(details?.counts) ||
        resultFailed(message)
      ) {
        // The mode's own array came back empty: nothing matched, which the
        // reader is entitled to read as a result.
        blocks.push(emptyBlock(paths ? "files" : "matches"));
        mapped = true;
      }
      break;
    }
    case "todo": {
      // A checklist is a list of items, not an argument dump: the host result
      // carries the committed list, its counts and its warnings, so the body
      // shows what the session holds rather than the argument that was sent.
      // A refused write committed nothing, so its own list must not appear as
      // if it had; the `error` note above is the whole body then.
      const checklist = resultFailed(message)
        ? null
        : todosBlock(args, details);
      if (checklist) blocks.push(checklist);
      // The host's success line ("Checklist updated: 2/3 completed; current:
      // …") restates what the checklist above already shows — the counts and
      // the in-progress item it names — so a routine write adds no second
      // section. Its warnings qualify the checklist itself, so they ride
      // inside that card (an unheaded line below the rows) rather than heading
      // a `Note` section of their own; the model still receives them through
      // the result text. A refused write reports through `error`, which
      // renders as its own note.
      mapped = true;
      break;
    }
    case "delegate": {
      // A lifecycle row (ADR 0089) has no brief and no report of its own: it
      // reports on subagents. Its body is the roster the runtime returned, as
      // a named table rather than the raw `delegations[]` JSON (D268).
      if (delegationLifecycleKind(message.toolName)) {
        // The joined reports are bounded at 50k chars by the runtime, which is
        // far too much for a `note`: an output block scrolls within a fixed
        // height and carries a copy button (D271).
        const text = envelopeTextOf(message);
        if (text) blocks.push(codeBlock("output", text, "markdown"));
        const roster = rosterBlocks(details);
        blocks.push(...roster);
        // A stop request that found nothing running still has its sentence.
        mapped = text !== null || roster.length > 0 || resultFailed(message);
        break;
      }
      // A delegation reads as brief in, report out. The counters that pi hands
      // back (`turns`, `toolCalls`, `usage`) are a footer, and `agent` already
      // labels the row, so neither repeats here.
      const brief = stringAt(args, "task");
      if (brief !== null) {
        blocks.push(codeBlock("input", brief, "markdown", { label: "task" }));
      }
      const report = options.hideDelegateReport
        ? null
        : delegateReport(message);
      if (report !== null) blocks.push(codeBlock("output", report, "markdown"));
      const counters = details
        ? Object.fromEntries(
            Object.entries(details).filter(
              ([key]) =>
                key !== "agent" &&
                key !== "error" &&
                key !== "modelId" &&
                key !== "thinkingLevel",
            ),
          )
        : {};
      if (Object.keys(counters).length > 0) {
        blocks.push(
          ...recordBlocks(counters, "details", {
            labelKey: "chat.toolBlockStats",
          }),
        );
      }
      break;
    }
    case "skill": {
      // The Skill tool answers with the loaded document as text; its card names
      // the document and renders the body (Markdown), instead of printing the
      // whole answer as one raw block.
      const text = typeof payload === "string" ? payload : envelopeTextOf(message);
      if (text !== null) {
        if (resultFailed(message)) {
          blocks.push({ kind: "note", role: "error", text });
        } else {
          const document = parseSkillDocument(text);
          const id = stringAt(args, "id") ?? (document?.id || "");
          // An answer the tool did not shape as a document still gets a name:
          // its own first line describes it better than the id the row summary
          // already shows.
          const heading = text.split("\n")[0].trim().slice(0, 120);
          const fields: ToolFieldRow[] = [];
          if (document?.location) {
            fields.push({ label: "location", value: document.location });
          }
          if (document?.references) {
            fields.push({ label: "references", value: document.references });
          }
          blocks.push({
            kind: "document",
            role: "output",
            title: document?.name || heading || id,
            id,
            fields,
            body: document?.body ?? text,
          });
        }
        mapped = true;
      }
      break;
    }
    case "toolSearch": {
      // The result names the tools it found and activated; the definitions
      // themselves stay in the catalog, so the card lists names only.
      const activated = valuesBlock("activated", details?.activated);
      const matches = valuesBlock("matches", details?.matches);
      // A successful activation records the same names again as
      // `addedToolNames`; that legacy carrier only speaks when the row reports
      // no `activated` list of its own, so one set of names is listed once.
      const added = activated
        ? null
        : valuesBlock("added", details?.addedToolNames);
      const groups = [activated, matches, added].filter(
        (block): block is ToolBlock => block !== null,
      );
      blocks.push(...groups);
      // The envelope sentence ("Activated on-demand tools: X. They are
      // available on the next model turn.") is the model-facing wrapper of the
      // lists above, so it is shown only where it is the whole answer — a
      // search that listed nothing — or where the call failed, and then as the
      // error it is.
      const text = envelopeTextOf(message);
      if (text && (groups.length === 0 || resultFailed(message))) {
        blocks.push({
          kind: "note",
          role: resultFailed(message) ? "error" : "notice",
          text,
        });
      }
      // What a tool search answers with is the names it found and that
      // sentence; its query and legacy carriers are not a second body.
      mapped = true;
      break;
    }
    case "schedule": {
      const acknowledged = stringAt(details, "id");
      const rows = scheduledTaskRows(
        "task",
        details?.task ?? details?.tasks ?? acknowledged,
        options.weekdayName,
      );
      if (rows) blocks.push(rows);
      const text = envelopeTextOf(message);
      if (text) blocks.push({ kind: "note", role: "notice", text });
      mapped = rows !== null || text !== null;
      break;
    }
    case "browser":
    case "mode":
    case "context": {
      // Each of these answers with one sentence saying what it did; the state
      // it changed is in that text, and the arguments carry the target.
      const text = envelopeTextOf(message);
      if (text) blocks.push({ kind: "note", role: "notice", text });
      mapped = text !== null;
      break;
    }
    case "image": {
      // Results embed the image bytes, so the card reads the prompt and the
      // written files rather than falling back to a payload dump.
      const items = Array.isArray(args?.items) ? args.items : [];
      const prompts = valuesBlock(
        "prompt",
        items
          .map((item) => asRecord(item)?.prompt)
          .filter((prompt): prompt is string => typeof prompt === "string"),
      );
      if (prompts) blocks.push(prompts);
      const results = Array.isArray(details?.results) ? details.results : [];
      const written: string[] = [];
      for (const entry of results) {
        const record = asRecord(entry);
        if (record?.status === "succeeded" && typeof record.path === "string") {
          written.push(record.path);
        } else if (typeof record?.error === "string") {
          blocks.push({ kind: "note", role: "error", text: record.error });
        }
      }
      const files = filesBlock(written);
      if (files) blocks.push(files);
      mapped = true;
      break;
    }
    default:
      break;
  }

  // Host-side scoping notes ("results are truncated…", "N long lines were cut")
  // explain a short result, so they ride along with the blocks they qualify.
  const notice = stringAt(details, "notice");
  if (notice && (blocks.length > 0 || mapped)) {
    blocks.push({ kind: "note", role: "notice", text: notice });
  }

  /**
   * Lead a body with the failure sentence, and never repeat it: a mapping that
   * already prints the same sentence (a failed Skill answer, a generic payload
   * echo) has said it once.
   */
  const withFailureNote = (result: ToolBlock[]): ToolBlock[] => {
    const note = failureNote;
    if (!note) return result;
    return result.some((block) => "text" in block && block.text === note.text)
      ? result
      : [note, ...result];
  };

  if (blocks.length > 0 || mapped) return withFailureNote(blocks);
  // No per-tool mapping matched: render the payload itself readably, and keep
  // the untouched payload one explicit disclosure away (never in the summary
  // and never as the body a reader has to wade through). A failure's sentence
  // leads the payload it explains.
  if (typeof payload === "string" && payload.trim()) {
    return withFailureNote([codeBlock("output", payload)]);
  }
  if (details) {
    // A refusal whose record is only its verdict has nothing to add: the
    // sentence above is the explanation, and "accepted false" beside its own
    // JSON would make a reader expand a row to read "no" three times.
    if (failureNote && isBareFailureVerdict(details)) return [failureNote];
    return withFailureNote(withRawBlock(recordBlocks(details, "details"), details));
  }
  if (payload !== undefined && payload !== null) {
    return withFailureNote([codeBlock("output", safeJson(payload), "json")]);
  }
  // A failed call that recorded no result at all still owes the reader what is
  // known: the error the runtime attached, or an honest statement that none was
  // reported. Inventing a cause would be worse than saying nothing.
  if (resultFailed(message)) {
    const recorded = asRecord(message.error);
    const recordedText = stringAt(recorded, "message");
    const recordedCode = stringAt(recorded, "code");
    const text =
      recordedText ??
      options.failureNote?.(message.toolStatus === "denied" ? "denied" : "failed");
    if (text) {
      return [
        {
          kind: "note",
          role: "error",
          text,
          ...(recordedCode ? { code: recordedCode } : {}),
        },
      ];
    }
  }
  return [];
}

/**
 * Build the expanded body of a tool row. Called only while the row is open —
 * the work here is proportional to the payload, not to the render frequency.
 */
export function buildToolPresentation(
  message: ToolPresentationMessage,
  options: ToolPresentationOptions = {},
): ToolBlock[] {
  if (isAskToolName(message.toolName)) {
    const askToolBlock = askToolResultBlock(message);
    if (askToolBlock) return [askToolBlock];
  }
  // A failed self-handoff states its reason and nothing else: its record is a
  // submission verdict, so the payload is never rendered as fields or a raw
  // dump. Only the exact built-in takes this path; a plugin tool that merely
  // sounds similar keeps the ordinary failure presentation.
  if (isSubagentHandoffTool(message.toolName) && resultFailed(message)) {
    return handoffFailureBlock(message, options);
  }

  // The shipped Browser plugin owns its own row: a failure states only its
  // reason (never echoed arguments or raw state), and a known action renders
  // its own curated body. Anything else falls through to the generic mapping
  // rather than losing data. Only the exact tool takes this path; any other
  // tool whose name merely ends in `Browser` keeps the ordinary presentation.
  if (isBrowserPluginTool(message.toolName)) {
    if (browserFailed(message)) return browserFailureBlock(message, options);
    const curated = browserSuccessBlocks(message);
    if (curated) return curated;
  }
  // An accepted steer names only its human target task and the guidance text
  // actually sent — no receipt sentence, no status/result section, no raw
  // payload. Any other outcome keeps the accurate generic mapping, and only
  // the exact built-in takes this path.
  if (isTaskSteerTool(message.toolName)) {
    if (taskSteerFailed(message)) return taskSteerFailureBlock(message, options);
    const receipt = taskSteerReceiptBlocks(message, options);
    if (receipt) return receipt;
  }

  // A parent read renders its page when the payload strictly qualifies —
  // messages in order, never counters posed as a conversation. Anything
  // else (a refusal, a details-only projection, malformed JSON) keeps the
  // ordinary error/fields/raw mapping below, and only the exact built-in
  // takes this path.
  const parentPage = parentConversationPage(message);
  if (parentPage) return parentConversationBlocks(parentPage);
  if (isReadParentConversationTool(message.toolName) && resultFailed(message)) {
    // A failed parent read is one error sentence, like Skill's failed call:
    // the envelope's own explanation when it carries one, else the recorded
    // error, else the renderer's no-detail sentence. The counter/record
    // fields and the raw payload are not printed beside it - they restate
    // the refusal instead of explaining it.
    const details = asRecord(toolResultPayload(message));
    const reason =
      stringAt(details, "error") ??
      envelopeFailureText(message, details) ??
      stringAt(asRecord(message.error), "message") ??
      options.failureNote?.(
        message.toolStatus === "denied" ? "denied" : "failed",
      );
    return reason
      ? [
          {
            kind: "note",
            role: "error",
            text: reason,
          },
        ]
      : [];
  }

  const action = getToolAction(message.toolName);
  const args = asRecord(message.toolArgs);
  const payload = toolResultPayload(message);
  const blocks = resultBlocks(action, message, args, payload, options);
  // A parent read whose envelope was not a strictly valid page still owes
  // the reader its returned text verbatim, so the failure can be diagnosed
  // from the row instead of reducing to the counter-only details. This is
  // scoped to this tool's own degraded path; every other tool keeps the
  // generic mapping above untouched.
  const remainder = parentEnvelopeRemainder(message);
  const withRemainder =
    remainder.length > 0 ? [...blocks, ...remainder] : blocks;
  if (!args) return withRemainder;

  // Arguments are worth showing when the result blocks did not already carry
  // them (Read content, Bash command) and for opaque tools whose arguments are
  // the interesting part. A delegation places its own brief, so it opts out.
  // A run row's command was withheld above because the head shows it, so the
  // body must not print it back as an argument the moment a command prints
  // nothing (D226). A refused checklist is the same case in another shape: it
  // committed nothing, so its argument must not appear as an input list the
  // reader could mistake for the session's checklist.
  const headHasCommand =
    action === "run" &&
    options.hideSummaryArg === true &&
    getToolSummaryKey(message.toolName, args) !== null;
  // A mutation's evidence already states the file, the operation and the
  // change; `path`/`tag`/`ops` are how the change was requested, not what it
  // did, so the body must not print them beside the diff.
  const reviewedEdit =
    action === "edit" &&
    (reviewChangeFromMessage(message as unknown as UiMessage) !== null ||
      editDiffFromMessage(message as unknown as UiMessage) !== null);
  const wantArgs =
    action !== "delegate" &&
    !reviewedEdit &&
    !(action === "todo" && resultFailed(message)) &&
    !headHasCommand &&
    (blocks.length === 0 ||
      // An empty result is the answer, not a preamble the arguments explain.
      (blocks.every(
        (block) => block.role === "error" || block.role === "notice",
      ) &&
        !blocks.some((block) => block.kind === "empty")) ||
      action === "use" ||
      action === "fork" ||
      action === "fetch");
  if (!wantArgs) return withRemainder;
  const summaryKey = options.hideSummaryArg
    ? getToolSummaryKey(message.toolName, args)
    : null;
  const remaining = Object.fromEntries(
    Object.entries(args).filter(([key]) => key !== summaryKey),
  );
  if (Object.keys(remaining).length === 0) return withRemainder;
  return [...withRemainder, ...recordBlocks(remaining, "input")];
}
