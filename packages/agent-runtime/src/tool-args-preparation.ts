/**
 * Tool-call preparation: the window between "the model named this call" and
 * "the call actually runs".
 *
 * Pi reports a tool call block while it is still writing that block's
 * arguments. Providers differ: some emit an id and name up front, some start
 * with both empty and backfill them through argument deltas (including empty
 * ones), and some emit the whole call at once. The identity is only usable once
 * both are present, so this tracker reports each content block at most twice,
 * in content order: once when it becomes identifiable, and once when its
 * arguments are complete. Nothing is reported before there is an identity, and
 * a call whose identity only settles with its final arguments is reported once,
 * already complete.
 *
 * The tracker holds no transcript state of its own: it only answers "which
 * calls changed in this update", which the caller forwards as a transient
 * `tool_prepare` event. Nothing here is persisted. `toolcall_end` marks the end
 * of argument generation; execution may start later (or never), so the caller
 * never infers preparation from execution events.
 */

import type { AssistantMessageEvent } from "@earendil-works/pi-ai";

export type PreparingToolCall = {
  toolCallId: string;
  toolName: string;
  /** Bounded short description of a delegation start call, when parseable. */
  taskTitle?: string;
  /**
   * Cumulative decoded Markdown of a `SubmitReport` call's `report` argument
   * while it is still being written. Emitted only when the text changed since
   * the previous frame for the same call, and always before `tool_start`.
   * Preview only: never persisted and never delivered as the report.
   */
  reportPreview?: string;
  /**
   * Set only when this update reports the end of argument generation: the call
   * is fully written and its identity is final, so the preparing pulse stops.
   * Execution itself is still a separate, later event.
   */
  ready?: boolean;
};

export type ToolArgsPreparation = {
  /** Preparation changes from one stream event, in content order. */
  observe(event: AssistantMessageEvent): readonly PreparingToolCall[];
  /** Forget this message's progress when the next one starts. */
  reset(): void;
};

const NOTHING: readonly PreparingToolCall[] = Object.freeze([]);

/** A card title, not a brief: one line, bounded, never the raw arguments. */
const MAX_TASK_TITLE = 200;

/** Delegation start calls: the only calls whose card names their work. */
const DELEGATION_TOOLS = new Set(["task", "subagent"]);
/** The delegate's explicit final report: the only call whose draft streams. */
const REPORT_TOOL = "submitreport";

function bareToolName(toolName: string): string {
  const tail = toolName.split(".").pop() ?? toolName;
  return tail.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function taskTitle(toolName: string, args: unknown): string | undefined {
  if (!DELEGATION_TOOLS.has(bareToolName(toolName))) return undefined;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const description = (args as { description?: unknown }).description;
  if (typeof description !== "string") return undefined;
  const title = description.replace(/\s+/g, " ").trim();
  return title ? title.slice(0, MAX_TASK_TITLE) : undefined;
}

/**
 * Cumulative decoded Markdown of a `SubmitReport` call's `report` argument.
 *
 * Only this tool's draft streams: every other tool keeps its arguments
 * private, so a non-empty string here is always report text the model has
 * written so far, verbatim. Empty means nothing readable yet.
 */
function reportPreview(toolName: string, args: unknown): string | undefined {
  if (bareToolName(toolName) !== REPORT_TOOL) return undefined;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const report = (args as { report?: unknown }).report;
  return typeof report === "string" && report.length > 0 ? report : undefined;
}

type PreparedBlock = {
  toolCallId: string;
  toolName: string;
  /** Argument generation already ended for this content block. */
  ready: boolean;
  /** Last preview already reported for this content block. */
  lastPreview?: string;
}

export function createToolArgsPreparation(): ToolArgsPreparation {
  /** Content index → what is already known about that call. */
  const preparedContent = new Map<number, PreparedBlock>();
  return {
    observe(event) {
      if (
        event.type !== "toolcall_start" &&
        event.type !== "toolcall_delta" &&
        event.type !== "toolcall_end"
      ) {
        return NOTHING;
      }
      const final = event.type === "toolcall_end";
      // A batch's parallel calls stream and finish independently: only the
      // block this frame ended is complete, never its still-streaming siblings.
      const finalIndex = final ? event.contentIndex : -1;
      const content = event.partial.content;
      let updates: PreparingToolCall[] | undefined;
      for (let index = 0; index < content.length; index += 1) {
        const block = content[index];
        if (!block || block.type !== "toolCall") continue;
        // An empty id or name is not an identity yet: the call becomes
        // identifiable only when both are present, however late that is.
        const toolCallId = typeof block.id === "string" ? block.id.trim() : "";
        const toolName = typeof block.name === "string" ? block.name.trim() : "";
        if (!toolCallId || !toolName) continue;
        // The report draft is the call's own cumulative text: a frame reports
        // it only when it changed since the previous frame for the same call.
        const preview = reportPreview(toolName, block.arguments);
        const known = preparedContent.get(index);
        if (known) {
          if (known.ready) continue;
          if (index !== finalIndex) {
            if (preview === undefined || preview === known.lastPreview) continue;
            known.lastPreview = preview;
            updates ??= [];
            updates.push({ toolCallId, toolName, reportPreview: preview });
            continue;
          }
          known.ready = true;
          known.lastPreview = preview ?? known.lastPreview;
          updates ??= [];
          // The description is complete only now, so this frame carries its
          // final bounded spelling — never a per-delta resend of a
          // half-written argument. An ordinary tool carries no title. The
          // report draft keeps its existing pulse shape and carries the final
          // text with it.
          const title = taskTitle(toolName, block.arguments);
          const finalPreview = known.lastPreview;
          updates.push({
            toolCallId,
            toolName,
            ...(title ? { taskTitle: title } : {}),
            ...(finalPreview !== undefined ? { reportPreview: finalPreview } : {}),
            ready: true,
          });
          continue;
        }
        const title = taskTitle(toolName, block.arguments);
        preparedContent.set(index, {
          toolCallId,
          toolName,
          ready: index === finalIndex,
          ...(preview !== undefined ? { lastPreview: preview } : {}),
        });
        updates ??= [];
        updates.push({
          toolCallId,
          toolName,
          ...(title ? { taskTitle: title } : {}),
          ...(preview !== undefined ? { reportPreview: preview } : {}),
          // A call whose identity first appears with its final arguments never
          // pulses: it is already complete on arrival.
          ...(index === finalIndex ? { ready: true } : {}),
        });
      }
      return updates ?? NOTHING;
    },
    reset() {
      preparedContent.clear();
    },
  };
}
