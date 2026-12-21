import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * Roving focus for a transcript anchored menu's items: ArrowUp/ArrowDown move
 * by one (wrapping), Home/End jump to the first/last item. Shared by the user
 * row's delete-scope menu and the assistant turn's rebuild-mode menu so both
 * surfaces navigate identically.
 */
export function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    ),
  );
  if (!items.length) return;
  event.preventDefault();
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
}
