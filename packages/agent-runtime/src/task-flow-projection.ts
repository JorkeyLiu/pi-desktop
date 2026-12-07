/**
 * Deterministic task-flow projection.
 *
 * A task-flow rebuild replaces the model's working context with the real
 * conversation it has actually had: every user and assistant text message, in
 * order, with their original roles. Everything that existed only to drive a
 * tool — ordinary call arguments and results, delegation briefs and reports,
 * pre-boundary thinking, hosted search payloads — is folded into a short,
 * clearly labelled historical record on the assistant message that produced it.
 * Nothing here asks a model for anything: the projection is a pure function of
 * the raw transcript.
 *
 * The rules exist to keep the rebuilt context provider-valid:
 *
 * - No raw tool call survives unless its result does too. Ordinary and
 *   delegation calls become text, so there is no call without an answer and no
 *   result without a call.
 * - `Skill` and `asktool` keep their exact call/result pair: the model needs
 *   the loaded document and the real user answer, not a paraphrase of them.
 *   Only a successful pair is kept; a failed or skipped call becomes history,
 *   and no answer is ever invented.
 * - One committed todo list survives — the latest successful `TodoWrite`
 *   result, with the list the host committed, verbatim. A failed write never
 *   replaces a committed one.
 * - No original image bytes survive in the projected prefix. Text, roles, and
 *   order stay exactly as recorded, and an image block is replaced in place by
 *   the `@path` reference the message recorded for it, so the link survives
 *   without its bytes. A message that held only images and carries no recorded
 *   reference keeps its place behind one fixed omission marker instead of
 *   inventing a path or dropping its turn.
 * - Thinking and hosted-search payloads are dropped. They are not
 *   communication, and replaying them is the pre-boundary detail this rebuild
 *   exists to remove.
 *
 * The projection is deliberately dependency-light: no import of `runtime.ts`,
 * so it can never form a cycle with it. Shape and marker constants live in
 * `compaction-tail.ts`; this module owns only the projection rules.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { TaskFlowStats } from "@pi-desktop/shared";
import { isRecord, truncateTextWithMarker } from "./agent-messages.js";
import {
  CHECKPOINT_TRUNCATION_MARKER,
  TASK_FLOW_RETAINED_TAIL_SHAPE,
} from "./compaction-tail.js";
import type { ReasoningReplayIdentity } from "./reasoning-replay.js";

/**
 * Fixed, non-narrative checkpoint summary. The host rejects an empty summary,
 * and the model never reads this text: `session-context.ts` emits the projected
 * retained tail instead of a compaction summary message for task flow.
 */
export const TASK_FLOW_SUMMARY_MARKER =
  "[task-flow rebuild: conversation history was rebuilt deterministically from the raw transcript; no model summary was generated]";

/**
 * Non-substantive reasoning stand-in for strict Completions relays that reject
 * an assistant message without a `reasoning_content` field. It states the
 * truth — earlier reasoning was not retained — and never invents thoughts.
 */
export const TASK_FLOW_REASONING_STANDIN =
  "[context rebuilt: earlier reasoning was not retained]";

/**
 * Tool names whose calls are folded into historical records rather than kept
 * as executable calls. These mirror the canonical declaration sites
 * (`runtime.ts`, `subagent.ts`); `task-flow-projection.test.ts` asserts they
 * stay identical, so a rename cannot silently drop a receipt.
 */
export const DELEGATION_TOOL_NAMES = [
  "Task",
  "TaskWait",
  "TaskList",
  "TaskSteer",
  "TaskStop",
] as const;

/** The skill-loading tool; a successful pair is kept verbatim. */
export const SKILL_TOOL_NAME = "Skill";

/** The user-question tool; its real question and answer stay a pair. */
export const ASKTOOL_TOOL_NAME = "asktool";

/** Tool names that keep their real call/result pair verbatim when successful. */
export const PRESERVED_PAIR_TOOL_NAMES = [
  SKILL_TOOL_NAME,
  ASKTOOL_TOOL_NAME,
] as const;

/** The checklist tool; only its latest successful commit survives. */
export const TODO_TOOL_NAME = "TodoWrite";

/** Longest single historical note this module keeps before truncating it. */
const MAX_HISTORICAL_NOTE_CHARS = 240;

/**
 * Fixed text that stands in for an image block the rebuild had no recorded
 * reference for. A user message or tool result with an empty content list is
 * not a request a provider accepts, so the message keeps its position and role
 * behind this one honest line. It names no path and describes no picture: an
 * image the message placed inline is normally replaced by the `@path` the
 * attachment recorded, and an image with no recorded reference has none to
 * name.
 */
export const TASK_FLOW_IMAGE_OMISSION_MARKER =
  "[historical image omitted: the rebuilt context keeps no original image bytes]";

/** Assistant stop reasons pi drops from the rebuilt model context (D446). */
export const DROPPED_STOP_REASONS = new Set(["error", "aborted", "deferred"]);

const DELEGATION_SET: ReadonlySet<string> = new Set(DELEGATION_TOOL_NAMES);
const PRESERVED_PAIR_SET: ReadonlySet<string> = new Set(
  PRESERVED_PAIR_TOOL_NAMES,
);

/** Whether a tool's successful call/result pair is preserved verbatim. */
export function isPreservedPairTool(name: string): boolean {
  return PRESERVED_PAIR_SET.has(name);
}

export type ProjectedCall = {
  id: string;
  name: string;
  arguments: unknown;
};

type BoundedText = { text: string; truncated: boolean };

function boundedText(text: string): BoundedText {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_HISTORICAL_NOTE_CHARS) {
    return { text: trimmed, truncated: false };
  }
  return {
    text: truncateTextWithMarker(
      trimmed,
      MAX_HISTORICAL_NOTE_CHARS,
      CHECKPOINT_TRUNCATION_MARKER,
    ),
    truncated: true,
  };
}

/** Content blocks of one message, whatever shape its role uses. */
export function contentBlocks(message: AgentMessage): unknown[] {
  const content: unknown = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : [];
}

/** One assistant tool call, or `undefined` when the block is malformed. */
export function projectedCall(block: unknown): ProjectedCall | undefined {
  if (!isRecord(block) || block.type !== "toolCall") return undefined;
  const { id, name, arguments: args } = block;
  if (typeof id !== "string" || typeof name !== "string") return undefined;
  return { id, name, arguments: args };
}

/** A non-empty text block, or `undefined` when it carries nothing. */
export function keptTextBlock(
  value: unknown,
): { type: "text"; text: string } | undefined {
  if (!isRecord(value) || value.type !== "text") return undefined;
  const text = typeof value.text === "string" ? value.text : "";
  return text.trim() ? { type: "text", text } : undefined;
}

function isDroppableAssistant(message: AgentMessage): boolean {
  if (message.role !== "assistant") return false;
  const stopReason = (message as { stopReason?: string }).stopReason ?? "";
  return DROPPED_STOP_REASONS.has(stopReason);
}

/** Status a result records, independent of the call it answered. */
function resultStatus(result: ToolResultMessage | undefined): string {
  if (!result) return "no result recorded";
  if (result.isError) return "error";
  const details = (result as { details?: unknown }).details;
  if (
    isRecord(details) &&
    typeof details.status === "string" &&
    details.status.trim()
  ) {
    return details.status.trim();
  }
  return "ok";
}

/** `delegationId` as the Task result recorded it, when it recorded one. */
function recordedDelegationId(
  result: ToolResultMessage | undefined,
): string | undefined {
  const details = result?.details;
  if (!isRecord(details)) return undefined;
  const value = details.delegationId;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The short label the model already attached to this call, never the brief. */
function callDescription(call: ProjectedCall): string | undefined {
  const args = isRecord(call.arguments) ? call.arguments : undefined;
  const description =
    typeof args?.description === "string" ? args.description.trim() : "";
  return description || undefined;
}

/** Delegation ids named by a control call's plural argument. */
function namedDelegationIds(call: ProjectedCall): string[] {
  const args = isRecord(call.arguments) ? call.arguments : undefined;
  return Array.isArray(args?.delegationIds)
    ? args.delegationIds.filter(
        (value): value is string =>
          typeof value === "string" && value.trim().length > 0,
      )
    : [];
}

/** The single delegation a `resume` / control call named in its arguments. */
function argumentDelegationId(call: ProjectedCall): string | undefined {
  const args = isRecord(call.arguments) ? call.arguments : undefined;
  const value =
    typeof args?.delegationId === "string" ? args.delegationId.trim() : "";
  return value || undefined;
}

function toolReceipt(
  call: ProjectedCall,
  result: ToolResultMessage | undefined,
): BoundedText {
  return boundedText(
    `[historical tool record] callId=${call.id} tool=${call.name} status=${resultStatus(result)}`,
  );
}

/**
 * One delegation line. It names the call, its outcome, the delegation it
 * belongs to, the resume target, the agent, and the existing short
 * description. The brief and the report are never carried.
 */
function delegationReceipt(
  call: ProjectedCall,
  result: ToolResultMessage | undefined,
): BoundedText {
  const fields = [
    `[historical delegation record] callId=${call.id}`,
    `tool=${call.name}`,
    `status=${resultStatus(result)}`,
  ];
  const delegationId =
    recordedDelegationId(result) ?? argumentDelegationId(call);
  if (delegationId) fields.push(`delegationId=${delegationId}`);
  const agent =
    isRecord(call.arguments) && typeof call.arguments.agent === "string"
      ? call.arguments.agent.trim()
      : "";
  if (agent) fields.push(`agent=${agent}`);
  const resume =
    isRecord(call.arguments) && typeof call.arguments.resume === "string"
      ? call.arguments.resume.trim()
      : "";
  if (resume) fields.push(`resume=${resume}`);
  const named = namedDelegationIds(call);
  if (named.length) fields.push(`delegationIds=${named.join(",")}`);
  const description = callDescription(call);
  if (description) fields.push(`objective="${description}"`);
  return boundedText(fields.join(" "));
}

/**
 * The committed checklist, rendered verbatim from the host's own result
 * details: item text, status, and priority are committed state the next turn
 * continues from, so this receipt is never shortened.
 */
function todoReceipt(
  call: ProjectedCall,
  result: ToolResultMessage,
): { text: string; counted: number } {
  const details = isRecord(result.details) ? result.details : undefined;
  const todos = Array.isArray(details?.todos) ? details.todos : [];
  if (todos.length === 0) {
    return {
      text: `[historical todo list] callId=${call.id} status=ok cleared`,
      counted: 0,
    };
  }
  const lines = [`[historical todo list] callId=${call.id} status=ok`];
  for (const item of todos) {
    if (!isRecord(item) || typeof item.content !== "string") continue;
    const status = typeof item.status === "string" ? item.status : "pending";
    const priority = typeof item.priority === "string" ? item.priority : "";
    lines.push(
      `- [${status}] ${item.content}${priority ? ` (priority: ${priority})` : ""}`,
    );
  }
  return { text: lines.join("\n"), counted: 1 };
}

/** Search query a hosted-search block recorded, when it recorded one. */
function hostedSearchQuery(block: Record<string, unknown>): string | undefined {
  const input = block.input;
  if (typeof input === "string") return input.trim() || undefined;
  if (isRecord(input) && typeof input.query === "string") {
    return input.query.trim() || undefined;
  }
  return undefined;
}

/**
 * One hosted-search metadata line. The block's `wire` payload and result pages
 * are never carried: they are provider scratch, not conversation.
 */
function hostedSearchReceipt(
  block: Record<string, unknown>,
  index: number,
  citations: number,
): BoundedText {
  const fields = ["[historical web search record]"];
  fields.push(
    `blockId=${typeof block.blockId === "string" && block.blockId.trim() ? block.blockId.trim() : index}`,
  );
  fields.push(
    `phase=${typeof block.phase === "string" && block.phase.trim() ? block.phase.trim() : "unknown"}`,
  );
  fields.push(
    `status=${typeof block.status === "string" && block.status.trim() ? block.status.trim() : block.isError === true ? "failed" : "unknown"}`,
  );
  const query = hostedSearchQuery(block);
  if (query) fields.push(`query="${query}"`);
  if (citations > 0) fields.push(`citations=${citations}`);
  return boundedText(fields.join(" "));
}

/** True for a provider image block, whatever its payload shape. */
function isImageBlock(value: unknown): boolean {
  return isRecord(value) && value.type === "image";
}

/**
 * User content kept verbatim except for original image bytes: real text stays
 * exactly as the user sent it, so the message keeps its role, order, and
 * conversation.
 *
 * Images are dropped from every message in the projected prefix, not only from
 * the newest one: the projection exists to remove pre-boundary payload detail,
 * and an image block is that detail. Each dropped block is replaced in place by
 * the `@path` reference its attachment recorded, when the caller supplies one,
 * so the link the user placed between words is still in the model's view
 * without a byte of the picture. A reference the message's own text already
 * carries is not repeated. A message that held nothing but images keeps its
 * place behind {@link TASK_FLOW_IMAGE_OMISSION_MARKER} when no reference was
 * recorded for any of its blocks, instead of disappearing from the
 * conversation or inventing a path.
 */
export function projectedUserContent(
  content: unknown,
  references: readonly string[] | undefined,
): string | unknown[] | undefined {
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const retained = content.filter(
    (block): block is { type: "text"; text: string } =>
      keptTextBlock(block) !== undefined,
  );
  const retainedText = retained.map((block) => block.text).join("\n");
  const kept: Array<{ type: "text"; text: string }> = [];
  let imageIndex = 0;
  let omittedImages = 0;
  for (const block of content) {
    const text = keptTextBlock(block);
    if (text) {
      kept.push(text);
      continue;
    }
    if (!isImageBlock(block)) continue;
    omittedImages += 1;
    const reference = references?.[imageIndex];
    imageIndex += 1;
    if (reference && !retainedText.includes(reference)) {
      kept.push({ type: "text", text: reference });
    }
  }
  if (kept.length > 0) return kept;
  return omittedImages > 0
    ? [{ type: "text", text: TASK_FLOW_IMAGE_OMISSION_MARKER }]
    : undefined;
}

/**
 * A retained `Skill` / `asktool` result exactly as it was recorded, minus its
 * image bytes: the pair stays a pair, the text stays verbatim, and an
 * image-only result keeps one deterministic marker line so the provider still
 * receives a non-empty result for the call it answers.
 */
export function projectedToolResult(message: AgentMessage): AgentMessage {
  const content: unknown = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return message;
  const kept = content.filter((block) => !isImageBlock(block));
  if (kept.length === content.length) return message;
  return {
    ...message,
    content:
      kept.length > 0
        ? kept
        : [{ type: "text", text: TASK_FLOW_IMAGE_OMISSION_MARKER }],
  } as AgentMessage;
}

/**
 * What the caller knows about the transcript beyond the provider messages.
 *
 * `imageReferences` is aligned with `source`: entry `i` lists the `@path`
 * reference text recorded for each image block of `source[i]`, in the order the
 * blocks appear. The projection reads no file and derives no path itself: it
 * only puts back the reference the transcript recorded where it removes the
 * image block.
 */
export type TaskFlowProjectionOptions = {
  imageReferences?: ReadonlyArray<readonly string[] | undefined>;
};

/**
 * Build the deterministic task-flow prefix from raw transcript messages.
 *
 * Only the messages a provider could actually replay are considered; the
 * function never looks at a checkpoint or a previously projected tail, so
 * repeated rebuilds always derive the same prefix from the same transcript.
 */
export function projectTaskFlow(
  source: readonly AgentMessage[],
  options: TaskFlowProjectionOptions = {},
): {
  messages: AgentMessage[];
  stats: TaskFlowStats;
} {
  const stats: TaskFlowStats = {
    version: 1,
    sourceMessages: source.length,
    projectedMessages: 0,
    preservedUsers: 0,
    preservedAssistants: 0,
    droppedThinking: 0,
    toolReceipts: 0,
    hostedSearchReceipts: 0,
    delegations: 0,
    skillCalls: 0,
    askToolCalls: 0,
    todoWrites: 0,
    droppedMessages: 0,
    truncatedReceipts: 0,
  };

  /** Every recorded result, by the call it answers. First record wins. */
  const results = new Map<string, ToolResultMessage>();
  for (const message of source) {
    if (message.role !== "toolResult") continue;
    const id = (message as { toolCallId?: unknown }).toolCallId;
    if (typeof id === "string" && id && !results.has(id)) {
      results.set(id, message);
    }
  }

  // One committed checklist survives. The latest successful write wins; a
  // later failed write is history only and cannot overwrite it.
  let committedTodoCallId: string | undefined;
  for (const message of source) {
    if (message.role !== "assistant") continue;
    for (const block of contentBlocks(message)) {
      const call = projectedCall(block);
      if (!call || call.name !== TODO_TOOL_NAME) continue;
      const result = results.get(call.id);
      if (result && !result.isError) committedTodoCallId = call.id;
    }
  }

  const messages: AgentMessage[] = [];
  /** Call ids whose result this projection kept as a real pair. */
  const preservedResultIds = new Set<string>();

  for (let index = 0; index < source.length; index += 1) {
    const message = source[index]!;
    if (message.role === "system") {
      // System declarations are carried by the checkpoint's
      // `details.systemMessageJson` journal, not by the projected tail.
      continue;
    }

    if (message.role === "user") {
      const content = projectedUserContent(
        (message as { content?: unknown }).content,
        options.imageReferences?.[index],
      );
      if (!content) {
        stats.droppedMessages += 1;
        continue;
      }
      messages.push({ ...message, content } as AgentMessage);
      stats.preservedUsers += 1;
      continue;
    }

    if (message.role === "toolResult") {
      const id = (message as { toolCallId?: unknown }).toolCallId;
      if (typeof id === "string" && preservedResultIds.has(id)) {
        messages.push(projectedToolResult(message));
      } else {
        // An ordinary result is already part of the receipt on its call; a
        // result whose call is gone would be an orphan the provider rejects.
        stats.droppedMessages += 1;
      }
      continue;
    }

    if (message.role !== "assistant") {
      stats.droppedMessages += 1;
      continue;
    }

    const blocks = contentBlocks(message);
    for (const block of blocks) {
      if (isRecord(block) && block.type === "thinking") {
        stats.droppedThinking += 1;
      }
    }

    if (isDroppableAssistant(message)) {
      // Failed, aborted and deferred assistants were transcript rows, never
      // model context (D446); their thinking is already counted above.
      stats.droppedMessages += 1;
      continue;
    }

    const content: unknown[] = [];
    const receipts: string[] = [];
    let keptCalls = 0;
    const citations = Array.isArray(
      (message as { hostedSearchCitations?: unknown }).hostedSearchCitations,
    )
      ? (message as { hostedSearchCitations: unknown[] })
          .hostedSearchCitations.length
      : 0;
    let searchIndex = 0;
    let searchReceipts = 0;

    for (const block of blocks) {
      const text = keptTextBlock(block);
      if (text) {
        content.push(text);
        continue;
      }
      if (isRecord(block) && block.type === "hostedSearch") {
        const receipt = hostedSearchReceipt(
          block,
          searchIndex,
          searchReceipts === 0 ? citations : 0,
        );
        searchIndex += 1;
        searchReceipts += 1;
        stats.hostedSearchReceipts += 1;
        if (receipt.truncated) stats.truncatedReceipts += 1;
        receipts.push(receipt.text);
        continue;
      }
      const call = projectedCall(block);
      if (!call) continue;
      const result = results.get(call.id);

      if (PRESERVED_PAIR_SET.has(call.name)) {
        if (result && !result.isError) {
          content.push({
            type: "toolCall",
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          });
          preservedResultIds.add(call.id);
          keptCalls += 1;
          if (call.name === SKILL_TOOL_NAME) stats.skillCalls += 1;
          else stats.askToolCalls += 1;
          continue;
        }
        // A failed or skipped question never becomes an invented answer.
        const receipt = toolReceipt(call, result);
        stats.toolReceipts += 1;
        if (receipt.truncated) stats.truncatedReceipts += 1;
        receipts.push(receipt.text);
        continue;
      }

      if (
        call.name === TODO_TOOL_NAME &&
        call.id === committedTodoCallId &&
        result
      ) {
        const receipt = todoReceipt(call, result);
        stats.todoWrites += receipt.counted;
        receipts.push(receipt.text);
        continue;
      }

      if (DELEGATION_SET.has(call.name)) {
        const receipt = delegationReceipt(call, result);
        stats.delegations += 1;
        if (receipt.truncated) stats.truncatedReceipts += 1;
        receipts.push(receipt.text);
        continue;
      }

      const receipt = toolReceipt(call, result);
      stats.toolReceipts += 1;
      if (receipt.truncated) stats.truncatedReceipts += 1;
      receipts.push(receipt.text);
    }

    if (receipts.length > 0) {
      content.push({ type: "text", text: receipts.join("\n") });
    }
    if (content.length === 0) {
      // An assistant with no communication text and no kept pair has nothing to
      // replay: a lone thinking block is exactly what this rebuild drops.
      stats.droppedMessages += 1;
      continue;
    }

    messages.push({
      ...message,
      content,
      stopReason: keptCalls > 0 ? "toolUse" : "stop",
    } as AgentMessage);
    stats.preservedAssistants += 1;
  }

  stats.projectedMessages = messages.length;
  return { messages, stats };
}

/**
 * Satisfy a strict Completions relay that rejects an assistant message without
 * `reasoning_content`.
 *
 * The rebuild drops pre-boundary thinking on purpose, so nothing real is left
 * to replay. When the bound model requires reasoning replay, every assistant
 * message gets one fixed, non-substantive thinking block stating that earlier
 * reasoning was not retained, and the live request identity so pi-ai
 * `transformMessages` keeps the block on the wire. The assistant's own text
 * stays assistant text; nothing is relabelled as a user turn and no reasoning
 * content is invented.
 */
export function normalizeTaskFlowReasoningReplay(
  messages: readonly AgentMessage[],
  identity?: ReasoningReplayIdentity,
): AgentMessage[] {
  if (identity?.requiresCompletionsReasoningReplay !== true) {
    return [...messages];
  }
  return messages.map((message) => {
    if (message.role !== "assistant") return message;
    return {
      ...message,
      api: identity.api,
      provider: identity.provider,
      model: identity.model,
      content: [
        {
          type: "thinking",
          thinking: TASK_FLOW_REASONING_STANDIN,
          thinkingSignature: "reasoning_content",
        },
        ...contentBlocks(message),
      ],
    } as AgentMessage;
  });
}

/**
 * Marker a task-flow checkpoint stores so a restored runtime replays the whole
 * projected window verbatim instead of narrowing it to one user message.
 */
export { TASK_FLOW_RETAINED_TAIL_SHAPE };
