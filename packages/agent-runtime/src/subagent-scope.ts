/**
 * Per-run scope of a delegate's tools: permission, mutation Owner, worktree key,
 * and the context its tools read.
 *
 * Kept out of `runtime.ts` so the hotspot owns only thin call sites. The
 * functions are pure over their inputs; the runtime maps they record into are
 * passed in.
 *
 * Permission is the environment's effective session scope for the run
 * (ADR 0354), passed in by the runtime at admission; a definition never
 * contributes one. Absent an explicit scope the run uses the session
 * default, exactly like the root agent's own calls.
 */

import type { AgentTool, AgentMessage } from "@earendil-works/pi-agent-core";
import type { SubagentToolIdentity } from "./subagent-tool-identity.js";

/**
 * Delegate tool scope for one run: same permission/mutation Owner as `Task`.
 * The ledger stays optional so direct callers (and older call shapes) keep
 * working: without an owners binding the scope still applies, it is just not
 * recorded in the runtime maps.
 *
 * `contextMessages` answers "which agent is running this call". A delegate owns
 * its own conversation, so a tool that decides something from context — the
 * repeated `Skill` load is the first — must read the delegate's messages for
 * the duration of the call, never the session runtime's. The callback exists
 * only while the call runs, so a sibling delegate or a later resume never
 * inherits another agent's context.
 */
export function scopeDelegateTools(
  tools: AgentTool[],
  mutationOwner: string,
  worktreeKey?: string | undefined,
  owners?: {
    mutationOwners: Map<string, string>;
    permissionScopes: Map<string, unknown>;
    worktrees: Map<string, string>;
    /** Per-call context of the agent that owns the tool, keyed by call id. */
    callContexts?: Map<string, () => readonly AgentMessage[]>;
    /** The owning agent's live context; installed only while a call runs. */
    contextMessages?: () => readonly AgentMessage[];
    /**
     * The run's effective session permission scope, resolved at admission
     * from the current session value. Absent means the session default.
     */
    permissionScope?: string;
    /**
     * The owning run's tool identity authority. When present, the raw
     * provider id arriving here is translated to the call's execution id:
     * every map below and the underlying tool receive the execution id,
     * never the raw id. Absent keeps the legacy pass-through for direct
     * callers that carry no identity.
     */
    toolIdentity?: SubagentToolIdentity;
  },
): AgentTool[] {
  const scope = owners?.permissionScope;
  return tools.map((tool) => ({
    ...tool,
    execute: async (rawToolCallId, args, signal, onUpdate) => {
      const toolCallId = owners?.toolIdentity?.executionIdFor(rawToolCallId) ?? rawToolCallId;
      owners?.mutationOwners.set(toolCallId, mutationOwner);
      if (scope !== undefined) {
        owners?.permissionScopes.set(toolCallId, scope);
      }
      if (worktreeKey) owners?.worktrees.set(toolCallId, worktreeKey);
      const readContext = owners?.contextMessages;
      if (readContext) owners?.callContexts?.set(toolCallId, readContext);
      try {
        return await tool.execute(toolCallId, args, signal, onUpdate);
      } finally {
        owners?.permissionScopes.delete(toolCallId);
        owners?.worktrees.delete(toolCallId);
        owners?.mutationOwners.delete(toolCallId);
        owners?.callContexts?.delete(toolCallId);
      }
    },
  }));
}

/** Whether a delegate needs its own worktree (ADR 0329, Q11). */
export function delegateNeedsWorktree(
  workspaceRoot: string | undefined,
  toolNames: readonly string[],
): boolean {
  return (
    workspaceRoot !== undefined &&
    toolNames.some((name) => name === "Write" || name === "Edit")
  );
}
