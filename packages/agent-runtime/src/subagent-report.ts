/**
 * A delegate's explicit final report.
 *
 * A subagent's ordinary assistant text is transcript, not delivery: the parent
 * only ever receives a report the child actually submitted. The runtime owns
 * this tool the same way it owns the self-handoff tool, so it reaches no host
 * capability and needs no permission scope. A loop that would end without a
 * successful submission is corrected inside the same child run instead of
 * being read as a completed delegation.
 */

import { Type } from "typebox";
import type {
  AgentTool,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";

/** The delegate-visible tool the model submits its final report through. */
export const SUBAGENT_REPORT_TOOL_NAME = "SubmitReport";

/**
 * Pre-execution rejection for a report call sharing its turn with other tools.
 *
 * pi-agent-core only terminates a batch when every result terminates. A mixed
 * batch must therefore never accept a report: a sibling terminal failure would
 * otherwise settle the parent as failed while the child believed it had
 * finished. The call is blocked before the tool runs, and the reason is a
 * correction the model can act on.
 */
export const SUBAGENT_REPORT_SOLO_REJECTION =
  "SubmitReport must be the only tool call in this assistant turn. " +
  "Finish or handle the other tools, then call SubmitReport alone in a new turn. " +
  "No report was submitted.";

/**
 * Corrective continuations one run may receive after ending without a report.
 *
 * This is a failure-side bound, not a cap on the work: a delegate that submits
 * after any correction finishes normally. It only stops a loop that keeps
 * ending without submitting from being continued forever.
 */
export const MAX_SUBAGENT_REPORT_RECOVERY = 3;

/**
 * The one field the model fills in: its complete report for the main agent.
 *
 * The report is free form and has no upper length bound. `minLength` rejects
 * an absent or empty argument before the tool runs; the runtime normalizer
 * additionally rejects whitespace-only text so a blank report can never be
 * accepted as a successful submission.
 */
export const SUBAGENT_REPORT_PARAMETERS = Type.Object({
  report: Type.String({
    minLength: 1,
    description:
      "The complete final report for the main agent. Include the result, the evidence (paths and line numbers), and anything you could not finish. Markdown is fine. This text is delivered as the report; ordinary assistant prose is not. SubmitReport must be the only tool call in its assistant turn.",
  }),
});

/** A validated submission, or the correction the child may act on. */
export type SubagentReportSubmission =
  | { ok: true; report: string }
  | { ok: false; error: string };

/**
 * Validate one submission.
 *
 * The argument schema already enforces a string of at least one character, so
 * this layer exists for the cases the schema cannot express: a whitespace-only
 * body, or a call the runtime receives with no usable argument shape. The
 * error text is written for the delegate to correct, not for a log.
 */
export function normalizeSubagentReport(args: unknown): SubagentReportSubmission {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      ok: false,
      error:
        `SubmitReport requires a \`report\` string. Call the ${SUBAGENT_REPORT_TOOL_NAME} tool again with the complete report for the main agent.`,
    };
  }
  const report = (args as { report?: unknown }).report;
  if (typeof report !== "string" || report.trim().length === 0) {
    return {
      ok: false,
      error:
        "The report cannot be empty. Write the complete report for the main agent, then call SubmitReport again with it in `report`.",
    };
  }
  return { ok: true, report };
}

/**
 * Block a report call that shares its finalized assistant turn with other
 * tool calls.
 *
 * The `beforeToolCall` context carries the whole assistant message, so this
 * uses the batch as the provider finalized it — not an order-dependent view
 * assembled from tools that happened to start first. Sibling calls are left
 * untouched and continue normally.
 */
export function rejectMixedSubagentReportBatch(
  context: BeforeToolCallContext,
): BeforeToolCallResult | undefined {
  if (context.toolCall.name !== SUBAGENT_REPORT_TOOL_NAME) return undefined;
  const toolCalls = context.assistantMessage.content.filter(
    (block) => block.type === "toolCall",
  );
  if (toolCalls.length <= 1) return undefined;
  return { block: true, reason: SUBAGENT_REPORT_SOLO_REJECTION };
}

/**
 * The runtime correction fed back when the child loop ends without a report.
 *
 * It enters the same delegate conversation as a follow-up user message: the
 * task, context, tools, and delegation stay exactly the same, and no new run is
 * started. The wording says that plainly so the model corrects its ending
 * instead of restating the task or delegating again.
 */
export function subagentReportCorrection(input: {
  attempt: number;
  maxAttempts: number;
}): string {
  return [
    "[Final report required]",
    `This delegated run cannot end yet because no final report was submitted. Ordinary assistant text stays in the transcript; the main agent does not receive it as a report.`,
    `Call the \`${SUBAGENT_REPORT_TOOL_NAME}\` tool alone, with the complete report in \`report\`. It must be the only tool call in the assistant turn: finish or handle any other tools first. Include the result, the evidence (paths and line numbers), and anything you could not finish.`,
    `Keep working on the same task with the same context and tools; do not start over, and do not delegate. This is corrective continuation ${input.attempt} of ${input.maxAttempts}.`,
  ].join("\n");
}

/**
 * The delegate-side submission tool.
 *
 * It carries no host capability: it only records the report in the run that
 * owns it. A successful standalone call terminates the current tool batch,
 * because the report is the run's terminal action; an invalid one returns a
 * normal tool error, which the loop feeds back to the model as a recoverable
 * correction. A call sharing its batch with other tools is blocked before
 * this tool runs, by `rejectMixedSubagentReportBatch`.
 */
export function createSubagentReportTool(options: {
  onSubmit: (args: unknown) => SubagentReportSubmission;
}): AgentTool {
  return {
    name: SUBAGENT_REPORT_TOOL_NAME,
    label: "Submit final report",
    description:
      "Submit the final report for this delegated task to the main agent. " +
      "Call it alone, as the only tool call in its assistant turn, once the work is finished or you are blocked with nothing further to try: " +
      "finish or handle any other tools first. " +
      "The report must be complete and self-contained (result, evidence with paths and line numbers, and unfinished work). " +
      "Ordinary assistant text is not delivered as the report. After a successful submission this run ends; " +
      "an invalid submission or a mixed batch returns an error you can correct and retry.",
    parameters: SUBAGENT_REPORT_PARAMETERS,
    execute: async (_toolCallId, args) => {
      const submitted = options.onSubmit(args);
      if (!submitted.ok) {
        return {
          content: [{ type: "text" as const, text: submitted.error }],
          details: { accepted: false },
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: "Report submitted to the main agent. This delegated run is complete; do not call SubmitReport again.",
          },
        ],
        details: { accepted: true },
        terminate: true,
      };
    },
  };
}
