import {
  KEYBOARD_SHORTCUTS,
  keybindingsConflict,
  resolveKeybinding,
  type KeybindingOverrides,
  type KeyboardShortcutDefinition,
  type ShortcutPlatform,
} from "@pi-desktop/shared";

/**
 * The catalog shortcut a newly recorded binding would collide with.
 *
 * Both sides resolve on the same platform and compare as physical chords, so
 * `Ctrl+K` recorded on Windows/Linux is caught against a saved `Mod+K` instead
 * of silently leaving one of the two unreachable. The settings section calls
 * this before persisting; keeping it here lets the decision be tested without
 * a DOM.
 */
export function findKeybindingConflict(
  shortcut: KeyboardShortcutDefinition,
  next: KeybindingOverrides,
  keybindings: KeybindingOverrides | undefined,
  platform: ShortcutPlatform,
): KeyboardShortcutDefinition | undefined {
  return KEYBOARD_SHORTCUTS.find(
    (candidate) =>
      candidate.id !== shortcut.id &&
      keybindingsConflict(
        resolveKeybinding(candidate, keybindings, platform),
        resolveKeybinding(shortcut, next, platform),
        platform,
      ),
  );
}
