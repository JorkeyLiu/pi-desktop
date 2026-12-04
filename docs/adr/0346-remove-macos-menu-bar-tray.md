# ADR 0346: Native macOS Dock lifecycle without a menu-bar tray

- Status: Accepted for implementation
- Date: 2026-12-04
- Deciders: PI-Desktop core
- Related: D216, D230, D677, ADR 0078, ADR 0090, E2E-124

## Context

PI-Desktop is a regular macOS application with a Dock tile, yet it also
created a menu-bar `Tray`. That extra duplicated the Dock, and the macOS
traffic-light minimize was intercepted to hide the window into the tray
instead of using the platform's native minimize. The unread badge for durable
task notifications is a Dock surface (`app.setBadgeCount`), but its initial
refresh/replay happened inside tray creation, so removing the tray naively
would also have disabled the Dock badge until the next notification event.

Windows and Linux still rely on the tray for close-to-tray and bounded session
navigation, so the shared tray session functionality must stay.

## Decision

1. Electron Main creates no `Tray` on macOS. `createTray()` returns at the
   platform boundary before resolving an icon or constructing a tray, so the
   startup call and every later close-behavior/window call are no-ops.
   Windows/Linux keep the existing tray, icon resolution, session groups,
   click/hover handlers, and close-to-tray behavior.
2. macOS keeps the native window lifecycle: minimize is the ordinary Dock
   transition, closing the window leaves the app running in the Dock, Dock
   activation (`activate` / `did-become-active`) recreates or shows the window,
   and the app remains a regular Cmd+Tab application. No `dock.hide` or
   activation-policy change is introduced.
3. The shell unread badge is initialized independently of tray creation.
   macOS startup starts its refresh/replay directly; its event and invoke
   subscriptions and its quitting guard remain unchanged. On Windows/Linux,
   tray creation still starts it as before.
4. No settings toggle is added and no IPC, host protocol, storage, or public
   contract changes.

## Consequences

- macOS has one application surface (the Dock) instead of a Dock plus a
  menu-bar extra; traffic-light minimize behaves like any other macOS app.
- The macOS tray template resource is no longer read at runtime. The packaged
  resource and icon-generation script entry are left untouched by this change.
- Windows/Linux behavior, including close-to-tray and tray session navigation,
  is preserved.
- Validation: `apps/desktop/test/macos-tray-removal.test.mjs` drives the
  lifecycle with a fake Electron boundary for both platform groups, and
  E2E-124 covers the native journey.
