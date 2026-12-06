/**
 * The leaf shapes one persisted row contributes to a model context.
 *
 * Three readers carry rows into a provider request: the session transcript that
 * owns the ordered history, the runtime that owns the frame a row replays in,
 * and a rebuilt delegate context. This module shares only the leaves they have
 * in common: the reasoning and text blocks an assistant row restores (with the
 * `thinkingSignature` a Completions DeepSeek replay needs), the carrier a
 * call/result pair borrows when its assistant row is gone, and the tool result
 * restored from whatever shape a host or plugin tool actually produced.
 *
 * Everything around those leaves stays with the caller, because it is policy
 * rather than shape: which rows are admitted at all (failure, interruption,
 * agent/tool boundary, empty turns), what provider identity a row replays under
 * (a session keeps the source its row recorded, a delegate uses its own bound
 * model), the order rows are emitted in, image hydration from persisted
 * attachments, hosted-search replay a session alone restores, and the budget
 * and checkpoint arithmetic applied to the produced messages. Sharing a branch
 * here therefore makes a shape available to every reader; it does not make
 * their admission or ordering decisions the same.
 */
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { UiMessage } from "@pi-desktop/shared";
import { isRecord, toJsonObject, toJsonValue, usageToPi } from "./agent-messages.js";

/** The on-demand tool catalog's search tool; its rows carry activation markers. */
export const TOOL_SEARCH_NAME = "ToolSearch";
/** Stands in for a persisted tool row that never recorded a result. */
export const MISSING_TOOL_RESULT_PLACEHOLDER = "[no tool result recorded]";
/** Stands in for a tool row whose call never came back. */
const INTERRUPTED_TOOL_RESULT_PLACEHOLDER =
  "[tool call was interrupted before a result was recorded]";

/**
 * The transport identity a restored assistant row replays under.
 *
 * A session keeps the identity its row recorded; a delegate uses the identity
 * of its own bound model. The shape is shared because the message is.
 */
export type AssistantTransportIdentity = {
  api: AssistantMessage["api"];
  provider: AssistantMessage["provider"];
  model: string;
};

/** JSON text for a value of unknown shape, never throwing on a cycle. */
export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Whether this frame is a Completions DeepSeek replay, which needs
 * `thinkingSignature` so `convertMessages` maps reasoning to
 * `reasoning_content` instead of dropping it (#296).
 */
export function replaysDeepSeekReasoning(
  api: AssistantMessage["api"],
  model: { compat?: unknown } | undefined,
): boolean {
  return (
    api === "openai-completions" &&
    (
      model?.compat as
        | { requiresReasoningContentOnAssistantMessages?: boolean }
        | undefined
    )?.requiresReasoningContentOnAssistantMessages === true
  );
}

/**
 * Assistant content one persisted row restores, in provider block order.
 *
 * `replay` is what the caller restored between reasoning and text: a session
 * restores its hosted-search content parts there, because grounding survives a
 * restart only by replaying them (D120). A delegate carries none.
 */
function restoredContent(
  row: Pick<UiMessage, "thinking" | "content">,
  options: {
    deepSeekCompletionsReplay: boolean;
    replay?: AssistantMessage["content"];
  },
): AssistantMessage["content"] {
  const content: AssistantMessage["content"] = [];
  if (row.thinking?.trim()) {
    content.push({
      type: "thinking",
      thinking: row.thinking,
      ...(options.deepSeekCompletionsReplay
        ? { thinkingSignature: "reasoning_content" as const }
        : {}),
    });
  }
  content.push(...(options.replay ?? []));
  if (row.content?.trim()) {
    content.push({ type: "text", text: row.content });
  }
  return content;
}

/**
 * One persisted or settled assistant row as the assistant message it stands
 * for — the same blocks, usage and stop reason whether or not provider replay
 * may carry the row. An empty result is a caller's signal that the row showed
 * nothing.
 */
export function assistantRowMessage(
  row: Pick<UiMessage, "thinking" | "content" | "usage">,
  identity: AssistantTransportIdentity,
  timestamp: number,
  options: {
    deepSeekCompletionsReplay: boolean;
    replay?: AssistantMessage["content"];
  },
): AssistantMessage {
  return {
    role: "assistant",
    content: restoredContent(row, options),
    api: identity.api,
    provider: identity.provider,
    model: identity.model,
    usage: usageToPi(row.usage),
    stopReason: "stop",
    timestamp,
  } as AssistantMessage;
}

/**
 * The assistant a call/result pair borrows when its own row is gone (a
 * truncated branch): providers reject an unpaired `toolUse`, so the result gets
 * a carrier of its own model frame and the call is appended to it.
 */
export function syntheticToolCarrier(
  identity: AssistantTransportIdentity,
  timestamp: number,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: identity.api,
    provider: identity.provider,
    model: identity.model,
    usage: usageToPi(undefined),
    stopReason: "toolUse",
    timestamp,
  } as AssistantMessage;
}

/**
 * Append one persisted tool row's call to the assistant that carries it.
 *
 * A row with no call id or name carries nothing, so a caller that admits such
 * rows anyway cannot produce a malformed call.
 */
export function carryToolCall(
  carrier: AssistantMessage,
  row: Pick<UiMessage, "toolCallId" | "toolName" | "toolArgs">,
): void {
  if (!row.toolCallId || !row.toolName) return;
  carrier.content.push({
    type: "toolCall",
    id: row.toolCallId,
    name: row.toolName,
    arguments: toJsonObject(row.toolArgs),
  });
  carrier.stopReason = "toolUse";
}

/** Deduplicated non-empty names out of a persisted name list. */
export function toolNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter(
        (name: unknown): name is string =>
          typeof name === "string" && name.length > 0,
      ),
    ),
  ];
}

/**
 * Read canonical and historical activation markers from a ToolSearch row.
 *
 * `details.addedToolNames` is the current marker, `details.activated` the
 * older one, and a top-level `addedToolNames` came before both. The first list
 * that is non-empty wins, so a row that recorded several never announces the
 * same activation twice.
 */
export function toolSearchActivatedNames(
  details: unknown,
  legacyAddedToolNames?: unknown,
): string[] {
  const record = isRecord(details) ? details : undefined;
  const candidates = [
    record?.addedToolNames,
    record?.activated,
    legacyAddedToolNames,
  ];
  for (const candidate of candidates) {
    const names = toolNameList(candidate);
    if (names.length > 0) return names;
  }
  return [];
}

/** Whether a result carries nothing but the placeholder this module wrote. */
export function isMissingToolResultPlaceholder(
  content: ToolResultMessage["content"],
): boolean {
  return (
    content.length === 1 &&
    content[0].type === "text" &&
    content[0].text === MISSING_TOOL_RESULT_PLACEHOLDER
  );
}

/** Text and image blocks out of one persisted result block list. */
function contentBlocksOf(
  raw: readonly unknown[],
): ToolResultMessage["content"] {
  const blocks: ToolResultMessage["content"] = [];
  for (const block of raw) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      blocks.push({
        type: "image",
        data: block.data,
        mimeType: block.mimeType,
      });
    }
  }
  return blocks;
}

/**
 * Rebuild a pi-ai tool result from a persisted tool row.
 *
 * Rows that never finished (app quit / abort mid-tool) restore as errored
 * results so the model knows the call produced nothing. The result arrives in
 * whatever shape the tool actually returned, and each shape has to survive a
 * restart rather than degrade into JSON: MCP and host results carry `content`
 * blocks, a plugin tool may return a bare content-block array (#1360), and a
 * host `Read` of an image returns a top-level `images` array whose picture the
 * model must still see (#1073). Activation markers keep their canonical
 * `details.addedToolNames` so a restart does not silently deactivate tools
 * (#225, #1225).
 */
export function toolResultFromUi(
  row: UiMessage,
  timestamp: number,
): ToolResultMessage {
  const raw: unknown = row.toolResult;
  const blocks = restoredResultBlocks(raw);

  const interrupted = row.toolStatus === "running";
  const rawRecord: Record<string, unknown> | undefined = isRecord(raw)
    ? raw
    : undefined;
  const rawAddedToolNames = rawRecord?.addedToolNames;
  const addedToolNames =
    row.toolName === TOOL_SEARCH_NAME
      ? toolSearchActivatedNames(rawRecord?.details, rawAddedToolNames)
      : toolNameList(rawAddedToolNames);
  if (blocks.length === 0) {
    blocks.push({
      type: "text",
      text: interrupted
        ? INTERRUPTED_TOOL_RESULT_PLACEHOLDER
        : MISSING_TOOL_RESULT_PLACEHOLDER,
    });
  }
  return {
    role: "toolResult",
    toolCallId: row.toolCallId ?? "",
    toolName: row.toolName ?? "",
    content: blocks,
    ...(toJsonValue(rawRecord?.details) !== undefined || addedToolNames.length > 0
      ? {
          details: {
            ...toJsonObject(rawRecord?.details),
            ...(addedToolNames.length > 0 ? { addedToolNames } : {}),
          },
        }
      : {}),
    isError:
      interrupted ||
      row.toolStatus === "error" ||
      row.toolStatus === "denied" ||
      row.isError === true,
    timestamp,
  };
}

/**
 * The blocks one persisted result value restores, in the shape the tool
 * actually returned it: a `content` block list, a bare block list (#1360), text,
 * or an opaque object whose pictures may ride a top-level `images` array
 * (#1073). Only a value that carried nothing at all restores nothing.
 */
function restoredResultBlocks(raw: unknown): ToolResultMessage["content"] {
  if (isRecord(raw) && Array.isArray(raw.content)) {
    return contentBlocksOf(raw.content);
  }
  if (Array.isArray(raw)) return contentBlocksOf(raw);
  if (typeof raw === "string") {
    // A blank string is still a result the tool returned, so it keeps the JSON
    // text it restored as before (`""` for an empty one) rather than falling
    // through to the missing-result placeholder.
    return [{ type: "text", text: raw.trim() ? raw : safeJson(raw) }];
  }
  if (raw === undefined || raw === null) return [];
  return restoredUnknownResult(raw);
}

/**
 * A result object in neither content-block nor string shape: its text becomes
 * JSON without the inline bytes, and a top-level `images` array stays image
 * content rather than base64 in the text channel.
 */
function restoredUnknownResult(raw: unknown): ToolResultMessage["content"] {
  const rawObject = isRecord(raw) ? raw : undefined;
  const images = rawObject?.images;
  if (!rawObject || !Array.isArray(images)) {
    return [{ type: "text", text: safeJson(raw) }];
  }
  const rest = { ...rawObject };
  delete rest.images;
  const blocks: ToolResultMessage["content"] = [
    { type: "text", text: safeJson(rest) },
  ];
  for (const image of images) {
    if (
      isRecord(image) &&
      typeof image.data === "string" &&
      typeof image.mimeType === "string"
    ) {
      blocks.push({
        type: "image",
        data: image.data,
        mimeType: image.mimeType,
      });
    }
  }
  return blocks;
}
