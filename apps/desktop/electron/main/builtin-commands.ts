import type { CommandItem, ComposerCommand } from "@pi-desktop/shared";

/**
 * Single source of truth for first-party commands: the palette search list
 * and the composer "/" menu aliases both derive from it (D123, spec 04 §7).
 */
export type BuiltinCommandDef = CommandItem & {
  /** Composer slash alias, unique across the merged command namespace. */
  slash: string;
};

export const BUILTIN_COMMANDS: BuiltinCommandDef[] = [
  { id: "builtin.session.new", title: "New task", category: "Session", keywords: ["new", "chat", "task"], source: "builtin", slash: "new" },
  { id: "builtin.agent.compact", title: "Compact conversation context", category: "Session", keywords: ["compact", "context", "tokens"], source: "builtin", slash: "compact" },
  { id: "builtin.mode.agent", title: "Switch to Agent", category: "Session", keywords: ["agent"], source: "builtin", slash: "agent-mode" },
  // A task-context rebuild is queued by the runtime, not applied by the
  // command; the transcript compaction row is the completion signal. The title
  // is an i18n key the renderer resolves (`commands.rebuildContext`).
  { id: "builtin.agent.rebuildContext", title: "commands.rebuildContext", category: "Session", keywords: ["rebuild", "context", "task"], source: "builtin", slash: "rebuild" },
  // A rebuild undo queues on the same runtime; its title is an i18n key
  // (`commands.undoContextRebuild`) resolved by the renderer, and the
  // transcript's rebuild marker disappearing is the completion signal.
  { id: "builtin.agent.undoContextRebuild", title: "commands.undoContextRebuild", category: "Session", keywords: ["undo", "rebuild", "context", "restore"], source: "builtin", slash: "undo-rebuild" },
];

/** Palette-shaped items (no slash field leaks into the palette contract). */
export function builtinPaletteItems(): CommandItem[] {
  return BUILTIN_COMMANDS.map(({ slash: _slash, ...item }) => item);
}

/** Composer "/" menu entries for the builtin group. */
export function builtinComposerCommands(): ComposerCommand[] {
  return BUILTIN_COMMANDS.map((def) => ({
    name: def.slash,
    kind: "builtin",
    title: def.title,
    ...(def.category ? { description: def.category } : {}),
    id: def.id,
  }));
}
