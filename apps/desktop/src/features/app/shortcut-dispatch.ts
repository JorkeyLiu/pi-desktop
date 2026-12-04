import {
  KEYBOARD_SHORTCUTS,
  keybindingMatchesEvent,
  resolveKeybinding,
  type AppMenuCommand,
  type KeybindingOverrides,
  type KeyboardShortcutId,
  type NativeMenuAction,
  type ShortcutPlatform,
} from "@pi-desktop/shared";
import { SHORTCUT_INTENTS } from "./shortcut-intents";

/**
 * Keys that only report a modifier press. They can never complete a chord.
 */
export const MODIFIER_ONLY_KEYS = new Set([
  "Alt",
  "AltGraph",
  "Control",
  "Meta",
  "Shift",
]);

/**
 * The subset of a DOM keyboard event the dispatcher reads. A real
 * `KeyboardEvent` satisfies it; tests build one from a binding string.
 */
export type ShortcutEvent = {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  preventDefault(): void;
};

/** One active plugin shortcut, already filtered to this project. */
export type PluginShortcutCandidate = {
  command: string;
  binding: string;
};

/**
 * Everything a shortcut can do, as the shell actually performs it. The
 * dispatcher decides *which* action a chord means; these callbacks are the
 * real external boundary.
 */
export type ShortcutEffects = {
  navigate(direction: "back" | "forward"): void;
  runMenuCommand(command: AppMenuCommand): void;
  openSearch(): void;
  togglePluginLauncher(): void;
  toggleSidebar(): void;
  toggleWorkPanel(): void;
  abort(): void;
  nativeMenuAction(action: NativeMenuAction): void;
  /** Returns whether the voice context consumed the key. */
  runVoice(id: "voiceToggle" | "voiceCancel"): boolean;
  executePluginCommand(command: string): void;
};

export type ShortcutDispatchInput = {
  event: ShortcutEvent;
  keybindings: KeybindingOverrides | undefined;
  platform: ShortcutPlatform;
  pluginShortcuts: readonly PluginShortcutCandidate[];
  effects: ShortcutEffects;
};

/**
 * Route one key event to exactly one action.
 *
 * Order matters and mirrors the shell's behavior: an incomplete event is
 * ignored; an app shortcut wins over a plugin shortcut; voice shortcuts get the
 * key first (and only prevent the browser default when the voice context takes
 * it); navigation does not repeat; every other action prevents the default
 * before running.
 *
 * Returns what handled the event (`null` when nothing did), which is what lets
 * the behavior tests assert one action per press.
 */
export function dispatchShortcut({
  event,
  keybindings,
  platform,
  pluginShortcuts,
  effects,
}: ShortcutDispatchInput): KeyboardShortcutId | "plugin" | null {
  if (MODIFIER_ONLY_KEYS.has(event.key) || event.isComposing || event.keyCode === 229) {
    return null;
  }
  const shortcut = KEYBOARD_SHORTCUTS.find((candidate) =>
    keybindingMatchesEvent(
      resolveKeybinding(candidate, keybindings, platform),
      event,
      platform,
    ),
  );
  if (!shortcut) {
    const pluginShortcut = pluginShortcuts.find((candidate) =>
      keybindingMatchesEvent(candidate.binding, event, platform),
    );
    if (!pluginShortcut) return null;
    event.preventDefault();
    effects.executePluginCommand(pluginShortcut.command);
    return "plugin";
  }
  const intent = SHORTCUT_INTENTS[shortcut.id];
  if (intent.kind === "voice") {
    if (event.repeat) return shortcut.id;
    if (effects.runVoice(intent.id)) event.preventDefault();
    return shortcut.id;
  }
  // Back/forward traversal advances once per physical press.
  if (event.repeat && intent.kind === "navigate") return shortcut.id;
  event.preventDefault();

  switch (intent.kind) {
    case "navigate":
      effects.navigate(intent.direction);
      break;
    case "menuCommand":
      effects.runMenuCommand(intent.command);
      break;
    case "search":
      effects.openSearch();
      break;
    case "pluginLauncher":
      effects.togglePluginLauncher();
      break;
    case "toggleSidebar":
      effects.toggleSidebar();
      break;
    case "toggleWorkPanel":
      effects.toggleWorkPanel();
      break;
    case "abort":
      effects.abort();
      break;
    case "native":
      effects.nativeMenuAction(intent.action);
      break;
    default: {
      const unhandled: never = intent;
      void unhandled;
    }
  }
  return shortcut.id;
}
