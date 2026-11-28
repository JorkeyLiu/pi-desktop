import type { AgentTool } from "@earendil-works/pi-agent-core";

/**
 * Primary-Agent harness retains a single open tool surface: every tool stays
 * declared and executable. The historical mode-guard helpers below are kept as
 * pass-through shims so older imports keep compiling.
 */

/** Declarations are grants now; nothing is hidden by agent identity. */
export function retainModeToolDeclaration(_name: string): boolean {
  return true;
}

/** No denial exists in the single-harness model. */
export function modeToolDenial(_name: string, _mode?: unknown): undefined {
  return undefined;
}

/** Execution guard is a no-op: return the tool unchanged. */
export function withModeExecutionGuard(tool: AgentTool, _denial?: () => string | undefined): AgentTool {
  return tool;
}
