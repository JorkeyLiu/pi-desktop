/**
 * A delegate's explicit termination: the tool that ends a continue-on-text run.
 *
 * The default delegate loop is passive: an ordinary assistant text ends it and
 * the last non-empty text is delivered as the result. When the session enables
 * `subagentContinueOnText`, that text-only turn stops being terminal, so the
 * run needs a signal that *is*: `SUBAGENT_TERMINATE_TOOL_NAME`, a
 * runtime-owned tool with no host capability. It records nothing and reaches
 * nothing; it only marks the turn that finishes the delegation.
 *
 * The report is not an argument. The delivered result is the last contiguous
 * run of ordinary assistant text, so the model writes its report as normal
 * text and calls the tool afterwards - the parent receives that text, not a
 * second paraphrase assembled for a tool call. Text the model writes in the
 * same message after the call is part of that same run.
 *
 * `SUBTLE`: pi-agent-core ends a tool batch only when *every* finalized result
 * in it reports `terminate`. A terminate call that shares its turn with other
 * calls therefore cannot end the run by itself, and must not silently discard
 * their work either. Two guarantees keep that honest: this tool declares
 * `executionMode: "sequential"`, so a batch that contains it runs one call at a
 * time instead of overlapping, and the run only lets it report `terminate`
 * when it is the sole call of its assistant message (see
 * `SubagentRun.afterToolCall`). A mixed turn runs every sibling call to
 * completion, tells the model the run did not end, and lets it call the tool
 * again on its own.
 */

import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";

/** The delegate-visible tool the model ends a continue-on-text run through. */
export const SUBAGENT_TERMINATE_TOOL_NAME = "SubagentTerminate";

const SUBAGENT_TERMINATE_PARAMETERS = Type.Object({});

/**
 * The delegate-side tool. It carries no host capability: it only marks the
 * batch that finishes the run that owns it, so it needs no entry in the
 * definition's assignable tool names and no permission scope.
 */
export function createSubagentTerminateTool(): AgentTool {
  return {
    name: SUBAGENT_TERMINATE_TOOL_NAME,
    label: "Finish delegated run",
    description:
      "Finish this delegated run. An ordinary text reply does not end it: after a plain answer the same loop keeps running, so call this tool when the task is complete. " +
      "The report the main agent receives is the ordinary assistant text you have already written - write the final report as normal text first, then call this tool. " +
      "Call it alone, in a turn of its own: when other tool calls run in the same turn the run keeps going so none of their work is dropped.",
    parameters: SUBAGENT_TERMINATE_PARAMETERS,
    // A batch containing this call runs one call at a time, so a termination
    // can never overlap a sibling tool's execution.
    executionMode: "sequential",
    execute: async () => ({
      content: [
        {
          type: "text" as const,
          text: "Termination recorded: this run ends after the current tool batch, and the main agent receives this run's last contiguous run of ordinary assistant text.",
        },
      ],
      details: { terminated: true },
      terminate: true,
    }),
  };
}
