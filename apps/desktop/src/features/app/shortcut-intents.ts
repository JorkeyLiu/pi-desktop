import type {
  AppMenuCommand,
  KeyboardShortcutId,
  NativeMenuAction,
} from "@pi-desktop/shared";

/**
 * What a catalog shortcut executes in the renderer shell.
 *
 * The catalog is the single source of shortcut ids, so the execution side is a
 * `Record<KeyboardShortcutId, ...>` rather than a hand-written switch: adding an
 * id to `KEYBOARD_SHORTCUTS` without deciding how it runs is a type error.
 */
export type ShortcutIntent =
  | { kind: "navigate"; direction: "back" | "forward" }
  | { kind: "menuCommand"; command: AppMenuCommand }
  | { kind: "search" }
  | { kind: "pluginLauncher" }
  | { kind: "toggleSidebar" }
  | { kind: "toggleWorkPanel" }
  | { kind: "abort" }
  | { kind: "native"; action: NativeMenuAction }
  | { kind: "voice"; id: "voiceToggle" | "voiceCancel" };

export const SHORTCUT_INTENTS: Record<KeyboardShortcutId, ShortcutIntent> = {
  navigateBack: { kind: "navigate", direction: "back" },
  navigateForward: { kind: "navigate", direction: "forward" },
  // The renderer and the native menu both reach the same shell command.
  newTask: { kind: "menuCommand", command: "newTask" },
  openProject: { kind: "menuCommand", command: "openProject" },
  openSettings: { kind: "menuCommand", command: "openSettings" },
  openSearch: { kind: "search" },
  openCommandPalette: { kind: "search" },
  openPluginLauncher: { kind: "pluginLauncher" },
  toggleSidebar: { kind: "toggleSidebar" },
  openWorkPanel: { kind: "toggleWorkPanel" },
  abort: { kind: "abort" },
  // The window toggle is a native action, not a close: it hides or restores
  // the window (D438/D439).
  toggleWindow: { kind: "native", action: "toggleMainWindow" },
  resetZoom: { kind: "native", action: "resetZoom" },
  zoomIn: { kind: "native", action: "zoomIn" },
  zoomOut: { kind: "native", action: "zoomOut" },
  toggleFullScreen: { kind: "native", action: "toggleFullScreen" },
  voiceToggle: { kind: "voice", id: "voiceToggle" },
  voiceCancel: { kind: "voice", id: "voiceCancel" },
};
