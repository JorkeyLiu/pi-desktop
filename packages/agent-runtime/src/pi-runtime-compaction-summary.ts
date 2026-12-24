import { randomUUID } from "node:crypto";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  Models,
  RetryCallbacks,
  RetryPolicy,
  SimpleStreamOptions,
  Usage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { classifyAgentError } from "./agent-errors.js";
import { addSummaryUsage } from "./compaction-summary-input.js";
import {
  convertToLlm,
  imageBlocksFromMessages,
  serializeConversation,
  textFromContent,
} from "./pi-runtime-messages.js";
import type {
  CompactResult,
  CompactionPreparation,
  Result,
  RuntimeThinkingLevel,
} from "./pi-runtime-types.js";
import { CompactionError } from "./pi-runtime-types.js";

const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const NEW_SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of next steps]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARY_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const TURN_PREFIX_PROMPT = `This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.

Summarize the prefix to provide context for the retained suffix:

## Original Request
[What did the user ask for in this turn?]

## Early Progress
- [Key decisions and work done in the prefix]

## Context for Suffix
- [Information needed to understand the retained recent work]

Be concise. Focus on what's needed to understand the kept suffix.`;

const MAX_SUMMARY_TOKENS = 0.8;

async function requestSummary(
  messages: AgentMessage[],
  model: Model<Api>,
  reserveTokens: number,
  options: {
    previousSummary?: string;
    customInstructions?: string;
    errorLabel?: string;
    thinkingLevel?: RuntimeThinkingLevel;
    signal?: AbortSignal;
    retry?: RetryPolicy;
    callbacks?: RetryCallbacks;
    prompt?: string;
    outputRatio?: number;
    systemPrompt?: string;
  },
  models: Models,
): Promise<Result<{ text: string; usage: Usage; stopReason: string; maxOutputTokens: number }>> {
  const maxTokens = Math.min(
    Math.floor((options.outputRatio ?? MAX_SUMMARY_TOKENS) * reserveTokens),
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
  const basePrompt = options.prompt ?? (options.previousSummary
    ? UPDATE_SUMMARY_PROMPT
    : NEW_SUMMARY_PROMPT);
  const summaryPrompt = options.customInstructions
    ? `${basePrompt}\n\nAdditional focus: ${options.customInstructions}`
    : basePrompt;
  const converted = convertToLlm(messages);
  const conversation = serializeConversation(converted);
  // The serialized form is text-only, so the image blocks themselves ride
  // alongside the prompt text: the summary model sees the same pictures the
  // canonical view carries instead of a silent drop at this boundary.
  const images = imageBlocksFromMessages(converted);
  let promptText = `<conversation>\n${conversation}\n</conversation>\n\n`;
  if (options.previousSummary) {
    promptText += `<previous-summary>\n${options.previousSummary}\n</previous-summary>\n\n`;
  }
  promptText += summaryPrompt;
  const context: Context = {
    systemPrompt: options.systemPrompt ?? SUMMARY_SYSTEM_PROMPT,
    messages: [{
      role: "user",
      content: [{ type: "text", text: promptText }, ...images],
      timestamp: Date.now(),
    }],
  };
  const requestOptions: SimpleStreamOptions = {
    maxTokens,
    ...(model.reasoning && options.thinkingLevel && options.thinkingLevel !== "off"
      ? { reasoning: options.thinkingLevel }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    cacheRetention: "none",
    sessionId: randomUUID(),
  };
  let response: AssistantMessage;
  const errorLabel = options.errorLabel ?? "Summarization";
  try {
    response = await retryAssistantCall(
      () => models.completeSimple(model, context, requestOptions),
      options.retry,
      options.signal,
      options.callbacks,
    );
  } catch (error) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        error: new CompactionError(
          "aborted",
          error instanceof Error ? error.message : `${errorLabel} aborted`,
        ),
      };
    }
    // Classify the failure itself (the thrown error/message), never a
    // message this transport composed around it: the classifier probes
    // leading "<status>:" markers, which only the provider's own text
    // carries.
    const classified = classifyAgentError(error);
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        error instanceof Error ? error.message : `${errorLabel} failed`,
        { retriable: classified.retriable, classifiedCode: classified.code },
      ),
    };
  }
  if (response.stopReason === "aborted") {
    return {
      ok: false,
      error: new CompactionError("aborted", response.errorMessage || `${errorLabel} aborted`),
    };
  }
  if (response.stopReason === "error") {
    // Classify the provider's own errorMessage (leading "<status>:"
    // markers included), not the label-prefixed string built here.
    const classified = classifyAgentError(response.errorMessage || "Unknown error");
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `${errorLabel} failed: ${response.errorMessage || "Unknown error"}`,
        { retriable: classified.retriable, classifiedCode: classified.code },
      ),
    };
  }
  // Thinking-only / output-limited replies extract to "" via textFromContent
  // (thinking blocks are excluded). An empty checkpoint would look like a
  // successful compaction while silently discarding working context.
  const text = textFromContent(response.content);
  if (!text.trim()) {
    const limited =
      response.stopReason === "length"
        ? " (output limited before any summary text)"
        : "";
    return {
      ok: false,
      error: new CompactionError(
        "invalid_output",
        `${errorLabel} failed: empty summary text${limited}`,
      ),
    };
  }
  return {
    ok: true,
    value: { text, usage: response.usage, stopReason: response.stopReason, maxOutputTokens: maxTokens },
  };
}

const HANDOFF_SYSTEM_PROMPT = `You are a context handoff assistant. Your task is to read a conversation between a user and an AI assistant, then write the handoff note a future instance of that same assistant needs in order to continue this work in a fresh context. Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the handoff text.`;

const HANDOFF_PROMPT = `Write the handoff your future self needs to continue this session in a fresh context. Any length in any structure -- prose, bullets, notes, a plan -- is accepted. There is no required outline. Facts that still matter, decisions and constraints that bind the remaining work, the files and state involved, what was verified and how, what is left to do, and anything still pending or running are the usual content of a handoff, but include only what this session actually needs and leave out the rest.

Before you finish, check your own handoff: could you resume this session from it alone, with none of the earlier history? The session continues with the same task, tools, permissions, and running delegations. Original user messages and direct replies are kept verbatim in the rebuilt history, so do not restate them; say what they now mean only where later work changed them. Everything else you do not write is gone. Keep it concise, but do not leave out something you would have to rediscover.`;

export async function generateSummaryWithUsage(
  currentMessages: AgentMessage[],
  models: Models,
  model: Model<Api>,
  reserveTokens: number,
  customInstructions: string | undefined,
  previousSummary: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<{ text: string; usage: Usage; stopReason: string; maxOutputTokens: number }>> {
  return requestSummary(currentMessages, model, reserveTokens, {
    ...(customInstructions ? { customInstructions } : {}),
    ...(previousSummary ? { previousSummary } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

/**
 * One isolated, no-tool handoff summary request for the runtime-owned
 * automatic handoff (see `runtime-handoff.ts`). The transport is exactly the
 * compaction summary transport -- same serialization, same `completeSimple`
 * on the caller-supplied `Models` collection (so provider headers and, for
 * delegate runs, `withCompactionRequestHeaders` isolation ride on it) --
 * with two deliberate differences: the prompt asks for free-form handoff
 * prose rather than the structured checkpoint format, and retries are left
 * to the caller. The handoff lifecycle owns its single attempt budget: it
 * counts invalid output (empty, truncated, oversized) as a failed attempt,
 * retries transient provider failures behind its own bounded cancellable
 * backoff, and never retries deterministic ones — so the pi-ai retry
 * classifier must not retry underneath it either: pass no retry policy
 * here (`retryAssistantCall` with an undefined policy is a single send).
 * Each failure instead carries the existing runtime classification
 * (`classifyAgentError` verdict on the `CompactionError`) and invalid
 * output carries the distinct `invalid_output` code, so the lifecycle
 * gates its retries on both without re-classifying provider text. The
 * returned `stopReason` and `maxOutputTokens` let the lifecycle validate
 * the raw reply before anything is installed.
 */
export async function generateHandoffSummaryWithUsage(
  currentMessages: AgentMessage[],
  models: Models,
  model: Model<Api>,
  reserveTokens: number,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<{ text: string; usage: Usage; stopReason: string; maxOutputTokens: number }>> {
  return requestSummary(currentMessages, model, reserveTokens, {
    prompt: HANDOFF_PROMPT,
    systemPrompt: HANDOFF_SYSTEM_PROMPT,
    errorLabel: "Handoff summarization",
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

function compactFileOperations(fileOps: CompactionPreparation["fileOps"]): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  return {
    readFiles: [...fileOps.read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  const sections = [
    ...(readFiles.length ? [`<read-files>\n${readFiles.join("\n")}\n</read-files>`] : []),
    ...(modifiedFiles.length ? [`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`] : []),
  ];
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

export async function compact(
  preparation: CompactionPreparation,
  models: Models,
  model: Model<Api>,
  customInstructions: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<CompactResult>> {
  let summary: string;
  let usage: Usage | undefined;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    let history = "No prior history.";
    let historyUsage: Usage | undefined;
    if (preparation.messagesToSummarize.length > 0) {
      const result = await requestSummary(
        preparation.messagesToSummarize,
        model,
        preparation.settings.reserveTokens,
        {
          ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
          ...(customInstructions ? { customInstructions } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(retry ? { retry } : {}),
          ...(callbacks ? { callbacks } : {}),
          ...(signal ? { signal } : {}),
        },
        models,
      );
      if (!result.ok) return result;
      history = result.value.text;
      historyUsage = result.value.usage;
    }
    const prefix = await requestSummary(
      preparation.turnPrefixMessages,
      model,
      preparation.settings.reserveTokens,
      {
        prompt: TURN_PREFIX_PROMPT,
        errorLabel: "Turn prefix summarization",
        outputRatio: 0.5,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(retry ? { retry } : {}),
        ...(callbacks ? { callbacks } : {}),
        ...(signal ? { signal } : {}),
      },
      models,
    );
    if (!prefix.ok) return prefix;
    summary = `${history}\n\n---\n\n**Turn Context (split turn):**\n\n${prefix.value.text}`;
    usage = addSummaryUsage(historyUsage, prefix.value.usage);
  } else {
    const result = await requestSummary(
      preparation.messagesToSummarize,
      model,
      preparation.settings.reserveTokens,
      {
        ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
        ...(customInstructions ? { customInstructions } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(retry ? { retry } : {}),
        ...(callbacks ? { callbacks } : {}),
        ...(signal ? { signal } : {}),
      },
      models,
    );
    if (!result.ok) return result;
    summary = result.value.text;
    usage = result.value.usage;
  }
  const { readFiles, modifiedFiles } = compactFileOperations(preparation.fileOps);
  summary += formatFileOperations(readFiles, modifiedFiles);
  return {
    ok: true,
    value: {
      summary,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: { readFiles, modifiedFiles },
    },
  };
}
