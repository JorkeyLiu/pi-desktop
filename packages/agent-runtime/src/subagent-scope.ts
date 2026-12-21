/**
 * Per-run scope of a delegate's tools: permission, mutation Owner, worktree key,
 * and the context its tools read.
 *
 * Kept out of `runtime.ts` so the hotspot owns only thin call sites. The
 * functions are pure over their inputs; the runtime maps they record into are
 * passed in.
 */

import { DEFAULT_SUBAGENT_PERMISSION } from "@pi-desktop/shared";
import type { AgentTool, AgentMessage } from "@earendil-works/pi-agent-core";
import type { SubagentDefinition, SubagentPermission } from "@pi-desktop/shared";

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
  definition: SubagentDefinition,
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
     * Effective permission scope overriding the definition's own (ADR 0353):
     * a child may never be more permissive than its delegating caller, so the
     * runtime computes the more restrictive of caller and definition scopes
     * and passes it here. Absent preserves the definition-scope behavior.
     */
    permissionScope?: SubagentPermission;
  },
): AgentTool[] {
  const scope = owners?.permissionScope ?? definition.permission ?? DEFAULT_SUBAGENT_PERMISSION;
  return tools.map((tool) => ({
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      owners?.mutationOwners.set(toolCallId, mutationOwner);
      if (scope !== DEFAULT_SUBAGENT_PERMISSION) {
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
