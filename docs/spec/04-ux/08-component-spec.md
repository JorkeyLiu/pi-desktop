# 08. Component Spec

> Layout and IA reference: [01-ui-ia.md](01-ui-ia.md)  
> Design tokens and foundations: [07-ui-design-system.md](07-ui-design-system.md)  
> Interaction behavior: [09-interaction-patterns.md](09-interaction-patterns.md)


> Shell layout is Codex-aligned: left thread sidebar (240–520px, default 275px), main transcript, floating bottom composer with runtime mode/permission/model controls, and a compact action-only top bar. Prefer neutral charcoal surfaces over blue-slate chrome.
>
> **Precedence rule**: where a metric or copy string below disagrees with a
> Codex parity decision in [decisions-log §D](../08-meta/decisions-log.md)
> (D034+), the decision log wins — it tracks the live gold captures. Known
> updated values: sidebar 240–520px (default 275px), toolbar 46px (not 44px),
> composer placeholder per D094/D066, home empty stack and bottom composer per
> D111/D204/D206,
> Projects index table per D066/D133, settings in the D063 codex shell presented
> in the single in-app floating window per D665 with the
> compact eight-destination directory from D090/D133/D166, and retained path-keyed
> project groups per D093 (which preserves D088's Temporary/exact-path boundary
> while restoring scoped project and conversation organization actions), and
> product branding/icon contract per D094/D160.

## 1. AppShell

### 1.1 Purpose

Outer frame that positions Topbar, Sidebar, MainChat, and WorkPanel. Owns resize logic, responsive collapse, and theme class.

### 1.2 Anatomy

```text
+------------------+------------------------------+------------------+
| Sidebar          | MainChat                     | WorkPanel        |
| (240–520px / 48px) | (flex-1)                   | (≥244px / dynamic|
|                  |                              |  hidden)         |
+------------------+------------------------------+------------------+
| Titlebar row: 46px, traffic lights at {x:16,y:16} (D034/D070)      |
+--------------------------------------------------------------------+
```

### 1.3 States

| State | Behavior |
|---|---|
| Launch | Sidebar expanded and work panel in the state the user left it (see §5.4); an explicit sidebar collapse is a per-session UI state, not a remembered preference, so every launch starts expanded while sidebar width and project grouping persist |
| Default (fresh profile) | Sidebar expanded, work panel hidden |
| Work panel open in a fixed client area | Work panel keeps its committed width while MainChat keeps its 450px hard floor; the expanded sidebar yields first when the budget is exhausted |
| Preview (maximize) | MainChat is unmounted and the work panel fills the client area beside the sidebar; a window-level chrome row keeps shell actions and native window controls available |
| Fullscreen | Topbar remains; sidebar toggle and artifact-driven panel stay available |

### 1.4 Interactions

- Sidebar toggle: keyboard shortcut + icon button in the expanded
  sidebar header; the button moves to the main titlebar while collapsed. The
  collapse and expand use a mounted-then-animated dock transition (entrance
  `sidebar-in`, exit `sidebar-out` keyframes) that mirrors the work-panel dock:
  the aside stays in the tree through the exit keyframe, then unmounts
  (`is-exiting` flag + `animationend` guard, with a timeout fallback).
  Entrance requires an explicit `is-entering` phase from a collapsed-to-expanded
  change on the presented main shell. Initial mounting restores the full
  retained layout directly. A presented secondary window never cancels or
  delays either phase: the chat shell keeps being mounted behind it, so no
  hidden shell is kept mounted solely to suppress animation and no return
  transition plays when the window closes.
- Sidebar width: the expanded column is user-resizable from 240px to 520px
  (default 275px) via the right-edge handle. Dragging below 160px collapses
  the sidebar and preserves the preferred expanded width (ADR 0141 / ADR 0290).
- Work panel collapse: the sole control is the viewport-fixed toggle in the
  window's top-right corner, available on every route whether the
  panel is open or closed; while a secondary window is presented the dock stays
  behind that window and the toggle keeps working. It does not sit in the work-panel content header.
  Opening and collapsing change only the shell's internal flex allocation; the
  native window bounds stay unchanged.
- Work panel preview: the header maximize action temporarily unmounts MainChat
  and expands the panel across the client area beside the sidebar. A window-level
  46px chrome row keeps New Task/sidebar and native window controls, with
  pointer passthrough and no drag/no-drag rectangle outside its controls.
  The panel header alone owns dragging in the preview pane; its border box
  excludes the shell action lane in both sidebar states on every platform.
  On macOS, collapsed-sidebar preview reserves 88px in windowed mode and 8px
  in fullscreen through the shared `--ds-window-lead-inset` token — the
  traffic-light cluster's right edge (76px, from `@pi-desktop/shared`) plus a
  12px gap. The main process uses that same shared geometry.
- Work panel resize: its inner left-edge handle changes the committed panel
  width in the renderer, so dragging left gives the panel more internal space
  and dragging right returns space to MainChat (§5.4)
- Window resize: native edges and corners on all platforms resize the fixed
  application window; Windows keeps Electron's frameless hit test without its
  painted thick-frame rim;
  they never resize or reserve the work panel. Responsive layout follows
  [07-ui-design-system.md](07-ui-design-system.md) §10.1

### 1.5 Accessibility

- Landmark roles: `<nav>` for sidebar, `<main>` for chat, `<aside>` for work panel, `<header>` for topbar
- Tab sequence: topbar → sidebar → main chat → work panel → composer; while a
  secondary window is presented, Tab cycles inside the plate and the chat shell
  is inert, so those landmarks are skipped

### 1.6 MVP constraints

- Sidebar width is user-resizable from 240px to 520px (default 275px) and
  remains independent from the collapsed icon-rail state; the work panel remains adjustable from its own divider
- The main pane renders one active transcript and one selected workspace while
  the sidebar may retain several project tabs/groups
- Sidebar and work-panel dock transitions animate their flex allocation as well
  as opacity/transform feedback, so MainChat reflows over the motion duration
  rather than jumping before the first painted frame.
- `AppShell` owns low-frequency shell/navigation state only. Streamed
  `messages`, active-turn rendering, inline chat errors, and active permission
  projection are subscribed inside a memoized `ChatSurface`, so a token update
  cannot rerender Sidebar, WorkPanel, window chrome, global dialogs, or toasts.
- Session selection exposes the destination row immediately, coalesces hover/
  focus prefetches, and keeps at most five recently visited transcripts in
  renderer memory. Transcript IO and required workspace alignment may run in
  parallel; navigation generations ensure that only the newest selection can
  project session, workspace, messages, and work-panel context.
- `ChatSurface` mounts one `SessionPane` per retained session, keyed by session
  id and bounded to three panes (the visible one plus the two most recent). Each
  pane owns its transcript DOM, scroll position, and mounted-row window for its
  lifetime, so a switch is a visibility swap rather than a rebuild. Inactive panes
  stay mounted but are hidden with `visibility: hidden` +
  `content-visibility: hidden` — never `display: none`, which would destroy the
  layout box and its scroll offset — and are `aria-hidden` and non-interactive.
  Eviction releases the DOM, not the renderer-lifetime reading bookmark. On
  return, restore the bookmarked message and its viewport offset. A bookmark
  that is still inside the committed page keeps that page untouched: no read,
  no shorter window, so the rows the reader had loaded stay loaded. Only a
  bookmark outside the committed page reads a bounded historical range around
  it, without search focus/highlighting, and that decision waits for the
  destination session's committed page instead of racing it.
  Explicit disclosure choices and the mounted-window budget survive eviction;
  bookmarks do not persist across renderer/app restarts.
- A pane renders the store's live `messages` while its session is the active one
  and its retained snapshot otherwise, so no pane can show another session's rows.
  While a session is running, or still holds live rows the durable page has
  not caught up to, its renderer-owned live cache is the lower-water mark for
  revalidation: a durable `session.get` result may add newer completed rows
  but must not erase an in-flight or not-yet-flushed assistant/tool tail, and
  must keep live rows that the bounded page dropped in chronological order so
  the newest turn stays in the mounted trailing window (D317, D324). Deleting
  a session releases its pane, snapshot, and live cache.
- While a destination with no retained pane is resolving, `ChatSurface` keeps the
  visible pane on its own session, exposes `aria-busy`, and shows a 2px progress
  track; the destination pane is revealed only once it has committed. A warm
  destination is revealed with no busy affordance at all. Nothing is dimmed and no
  skeleton-to-transcript animation is inserted (ADR 0137).
- Settings, Plugins, and Scheduled are route-level lazy modules loaded into the
  secondary window. Chat and shell chrome stay in the initial renderer bundle;
  the first open of a destination shows a compact localized status indicator
  inside its plate until the local chunk resolves.
  local chunk resolves.
- No status bar (deferred)

### 1.7 Platform application chrome

| Platform | Top-level chrome | Application menu |
|---|---|---|
| macOS | Native inset traffic lights at `{x:16,y:16}`; expanded sidebar Collapse control at right, with no logo/title; work-panel toggle is viewport-fixed at the window's top-right | System menu: PI-Desktop, File, Edit, View, Window, Help |
| Windows | Frameless 46px titlebar; sidebar actions at left; work-panel toggle then minimize/maximize/close stay viewport-fixed at the window's top-right | None inside the window |
| Linux | Frameless 46px titlebar; sidebar actions at left; work-panel toggle then minimize/maximize/close stay viewport-fixed at the window's top-right | None inside the window |

- macOS enables the native Electron `vibrancy: "sidebar"` source-list material
  with `visualEffectState: "followWindow"` and a transparent window backing
  (D348). `nativeTheme.themeSource` follows the app theme preference (`system` /
  `light` / `dark` / plugin base) so the material's light or dark plate matches
  the renderer. Vibrancy is re-applied only when that source changes; a missing
  plugin theme falls back to `system`. Main and settings navigation share the
  `.sidebar-surface` material, alongside any rendered `.sidebar-rail`; the
  settings shell ancestry is transparent but its content pane and titlebar stay
  opaque. The renderer adds a thin theme tint
  (`--ds-sidebar-glass-tint`, 40% dark / 55% light) plus a top/bottom sheen.
  The dock carries no seam or hairline: the glass meets the opaque main pane
  flush, so the only edge cue is the tint's natural change against the pane.
  The material carries the blur, so the tint must stay thin — the sheen is what
  keeps the surface reading as glass rather than a painted panel.
  `.main-pane`, `.main-titlebar`, and `.conversation-topbar` remain opaque
  `bg-primary` surfaces, so vibrancy does not spread across the whole window.
  Windows/Linux retain their existing opaque background and frameless behavior.
- The macOS system menu exposes New Task, Open Project, Settings, Command
  Palette, Sidebar, standard editing, zoom/fullscreen, window, Help, Logs, and
  Check for Updates actions. Windows/Linux expose equivalent product actions
  through in-app controls and keyboard shortcuts, with update checks in
  Settings -> Info.
- When Settings -> Info -> Developer mode is enabled, the macOS View menu
  additionally exposes the native developer-tools role. All platforms expose
  F12, and Windows/Linux also expose Ctrl+Shift+I; the commands and Settings
  Open console action are unavailable while the mode is disabled.
- Window buttons have localized tooltips and accessible names. The maximize
  glyph reflects the initial native state plus later maximize/unmaximize
  events. Each Windows/Linux button is an explicit non-drag pointer target so
  the surrounding titlebar drag region cannot consume minimize, maximize,
  restore, or close clicks. Their shared 112×46px control band is opaque
  `bg-primary`, preventing destination content from bleeding through the
  reserved titlebar surface. The band uses the same 1px `border-subtle` rule
  on its leading and bottom edges as the adjacent titlebar, completing one
  continuous chrome separator rather than introducing a stronger box seam.
- Minimize uses the platform's normal window model: Windows/Linux renderer and
  native-menu actions call native minimize and keep the taskbar entry, while
  macOS uses its native Dock minimize. Clicking a focused Windows taskbar
  button also uses native minimize; a second click restores/focuses the same
  window, while clicking a covered window brings it to the front. Tray
  activation restores and focuses tray-hidden windows; Quit remains explicit
  and, except for automated probes, confirms with a native warning before
  shutdown (D363). The Windows/Linux tray uses the product PNG tray resource;
  macOS has no menu-bar tray, and the monochrome template of the PI mark is
  retained only as a packaging/icon-generation asset, not an active menu-bar
  surface.
- Windows/Linux do not render File/Edit/View/Window/Help in the titlebar and
  do not reserve left-side space for an application menubar. F10 and
  Shift+F10 remain available to focused content.
- macOS native commands that create or reload a window wait for the renderer's menu
  subscription acknowledgement instead of relying on a timing delay.
- Plugin panel windows use the same strict 46px drag-band metric on every
  platform. All three use a frameless window with one minimal fixed top-right
  capsule containing minimize, maximize/restore, and close. The capsule stays
  inside the 46px band; the band is not clickable outside the capsule, and
  development panels show a localized reminder. The host renders no title;
  the plugin owns its title, toolbar, and all other visible content. The
  transparent band supports light/dark page appearance and reduced motion,
  stays isolated from plugin styles in a closed Shadow DOM, and exposes
  `--pi-plugin-titlebar-height: 46px` for fixed/sticky plugin content.
  Plugin-owned toolbars may opt into `-webkit-app-region: drag` while their
  interactive controls use `no-drag`.

---

### Native tray session menu

The Main-owned native menu contains Open, non-empty Running/Unread/Pinned
sections, and Quit. Each section has a disabled localized heading, single-line
session rows up to the share allocated to that group, and View more only when
it overflows that share. Session rows are globally deduplicated before
truncation. View more expands session navigation;
session rows enter their original conversation. The menu follows active locale
changes and never marks a result read merely by opening. macOS single-click
opens the attached menu; Open and double-click restore/focus the window.
See [ADR tray-session-shortcuts](/adr/tray-session-shortcuts).

## 2. Topbar

### 2.1 Purpose

Global controls bar: task title and window actions. Project scope remains
available in the title tooltip. The active session's primary-Agent picker and
model selection belong to the Composer. (Settings is reached from the command
palette / application menu, not the top bar.)

### 2.2 Anatomy

```text
[☰ Sidebar] [Task title]                          [＋ New] [🔍 Search]
```

(Icons described functionally; actual render uses Lucide SVGs. The `[☰ Sidebar]`
toggle renders **only when the sidebar is collapsed**; when the sidebar is
expanded it owns that control, so the top bar does not duplicate it. The
`[🔍 Search]` control is the chrome search entry; the expanded sidebar header
does not duplicate it. Keyboard shortcuts and the application menu remain
available.)

The conversation-topbar New task and Search tooltips append the effective,
platform-formatted shortcut. A custom binding replaces the default; an
explicitly unbound shortcut is omitted. The accessible name remains the
localized action label.

The conversation top bar renders for the chat route only; Scheduled, Plugins,
and Settings keep the frameless drag band. It owns the task title and
window actions only. Project scope remains in the title tooltip instead of adding
another visible label. The Composer owns the primary-Agent picker and the
combined model × reasoning selection (§11).

### 2.3 Layout

- Height: `--ds-toolbar-height` (46px; Codex toolbar rhythm, D034; supersedes
  the old 44px)
- Background: bg-primary for the conversation bar and every route-owned
  frameless drag band
- Border: border-subtle bottom on every route-owned titlebar surface
- Position: absolute 46px frameless band; `-webkit-app-region: drag` with
  `no-drag` on interactive controls; macOS reserves the left 88px for traffic
  lights (only when the sidebar is collapsed), Windows/Linux reserve the right
  120px for native window controls (112px hit targets plus an 8px visual
  buffer). The conversation titlebar also reserves the 28px work-panel toggle
  while the panel is closed. While the panel is open, that 120px band plus the
  toggle overlay the panel header instead, and the header ends its box before
  the band so the panel tab strip and `+` stay clear of the native control band.
  In preview mode the header's left border box starts after the shell actions
  plus an 8px gap, including expanded-sidebar New Task, on every platform.
  The left inset is 8px except collapsed-sidebar windowed macOS (88px through
  the shared lead-inset token). Fullscreen retains the action lane.
  Header-height background paint fills the excluded lane without an opaque
  overlay hiding tabs or panel actions.
  Resource close actions stay in their tabs so a second header `×` does not echo
  the native Windows close control (D357).
- Title cluster (task title) flexes to the remaining width after toolbar
  reservations (sidebar lead-in, action icons, work-panel toggle, and
  platform window controls). The visible title uses CSS ellipsis only when
  that width overflows; the full title remains in the native tooltip.
  The right cluster (action icons) is `flex: 0 0 auto`
  and is never squeezed by a long title. The conversation surface keeps a
  `min-width` so its content is not crushed on narrow windows.
- Project scope is available from the title tooltip but is not rendered as a
  second visible label.
- macOS fullscreen resets the left reserve to 8px (mirrors the sidebar header).
- Sticky: `z-sticky`
- Items: left-aligned controls, right-aligned actions
- Shell consistency: the chat topbar, non-chat drag band, Settings drag band,
  sidebar header, work-panel header, and native window-control band all use
  `--ds-toolbar-height`. Windows/Linux keep the same `--ds-window-controls-width`
  for the viewport-fixed control band; when the work panel opens, that
  reservation moves from the conversation titlebar onto the panel header so the
  controls do not travel with MainPane (D357). The panel header carries it by
  ending its own box before the band — a margin, not padding — because the
  native drag rectangle is the border box. The control band continues the
  titlebar's `border-subtle` bottom rule and uses the same token for its
  leading divider.
- Every chrome icon control is one 28px square (`--ds-work-panel-toggle-size`)
  with one transparent seat: the topbar's dock toggle, the viewport-fixed
  work-panel toggle, the preview/route-band lane actions, and the work-panel
  header's `+` and maximize/restore controls. A control matches its siblings
  instead of rendering at a size or on a surface of its own, so the icon alone
  carries it until the semantic hover wash paints a surface. The panel header's
  lane reserve is derived from that same control size rather than from a
  literal, and the toggle's open state is its glyph swap plus the engaged ink —
  no control in this family paints a filled or raised "on" pill.
  With the sidebar collapsed, Plugins and Scheduled render their sidebar/New Task
  actions inside `.main-titlebar`, not the preview-only
  `.window-chrome-row`. Both containers must share the same geometry, rest,
  hover, and disabled rules; route actions must not duplicate those declarations.
- Band reservation is platform-independent (D269). The band is opaque and
  absolutely positioned, so scrolling route content passes underneath it on
  every platform, macOS included. Every route surface that starts its own
  content at the top edge reserves the band: the transcript
  (`.thread-content`) and the destination-page frame (`.page-frame`, shared by
  Plugins and Scheduled) both pad by `--ds-toolbar-height`.
  Destination pages scroll in a route-owned content container separate from the
  chat transcript scroller; Composer-specific occlusion and follow behavior must
  not fade or hide destination rows at the bottom of the page.
  Without that reservation a page header renders behind the band and its title
  row is clipped. The plugin detail sheet reserves it too (D296): the sheet is
  mounted on the viewport overlay host, so its fixed layer is independent of
  the route scroller and the titlebar band.

### 2.4 States

| Element | Default | Running | Error | No workspace |
|---|---|---|---|---|
| Task title | session title (or untitled), uses the available width, with an ellipsis only on overflow | same | same | same |
| New task / Search | icon buttons | same | same | same |
| Composer stop control | hidden | visible only when the running composer draft is empty | hidden | hidden |
| Project name | title tooltip only | same | same | omitted |

### 2.5 Accessibility

- Every control is keyboard-reachable with Tab
- Composer stop control has `aria-label="Stop generating"`
- The Composer renders no transcription or speech control; the host speech
  capability is reachable only from IPC and plugins (ADR 0291).
- The topbar does not render a separate running-state indicator; the Composer
  submit control and transcript working feedback remain the running-state cues.

### 2.6 MVP constraints

- No search field in topbar (deferred)
- Notification history is the bounded D117 inbox; scheduled reminders,
  durable permission-request history, and notification preferences remain out
  of scope. Interactive prompt notifications are native-only and do not enter
  the inbox.

---

## 3. Sidebar

### 3.1 Purpose

Scoped project and session navigation, management, and notification access. The
expanded sidebar shows a global `Pinned` section when pins exist, followed by
path-less history under `Sessions` and retained project tabs under `Projects`; the
collapsed state is an icon rail. Retained tabs are renderer presentation state,
not additional host workspaces.
The sidebar body is reserved for Pinned, Sessions, and Projects; the footer exposes the
Plugins and Scheduled destinations beside Settings. Scheduled uses a clock
action with a localized accessible name and active state. Projects is managed
through Settings → Project archive.

Section-level create and sort controls stay visually quiet at rest and reveal
when the owning Sessions or Projects toolbar is hovered or keyboard-focused.
Project-group `+` and overflow controls follow the same hover/focus treatment;
their hit areas remain in the layout so revealing them does not shift labels.

### 3.2 Anatomy

```text
Expanded (~275px, D034/D070):
+---------------------------+
| [lights]             [◧] |  macOS
| [π] PI-Desktop       [◧] |  Windows/Linux
| PINNED                   |
|   • Pinned task  project-A|
| SESSIONS         [msg+][↕]|
|   • Path-less session   ↕|
| PROJECTS            [dir+]|
| [v] project-A      [+] … |
|   • Project session      |
| project-B      [>] [+] … |
|                           |
| [⚙][plug][bell]          [version]|
+---------------------------+

Collapsed (48px):
+----+
| ──  |
| ses |
| ses |
| ──  |
| [⚙][plug][☾][bell] |
+----+
```

### 3.3 Typography

Primary left-rail chrome stays body-sized so destinations remain readable next
to the 14px chat body. Session and project/group titles use the adjacent compact
tier; weight, indentation, and disclosure icons preserve their hierarchy:

| Surface | Token | Notes |
|---|---|---|
| Footer action icons | `--text-base` (14px) | Settings, Extensions, notifications; left side of footer |
| Session / thread titles | `--text-md` (13px) | Compact list content |
| Project / group titles, empty copy | `--text-md` (13px) | Hierarchy comes from weight and indentation |
| Section labels (`PINNED`, `SESSIONS`, `PROJECTS`) | `--text-sm` (12px) | Uppercase secondary labels; global pin project context uses the same size |
| Footer profile name + profile menu items | `--text-base` (14px) | Identity cluster matches nav body |
| Footer status / version | `--text-sm` (12px) | Right-aligned build/version chip |

Do not render primary sidebar list content below `--text-md`. Keep row heights
(≈28–32px) so density stays WorkBuddy/Codex-like while primary actions remain
visually distinct from list content.

### 3.4 States

| State | Behavior |
|---|---|
| Expanded | Full session titles visible |
| Sidebar width | 240–520px (default 275px); drag below 160px collapses |
| Collapsed | Icon rail — hover shows tooltip with session title |
| Active session | Active row background; the selected idle conversation carries the hollow idle mark, while manual, running, and outcome marks show on selected and unselected rows |
| Selecting session | Destination row receives the active treatment immediately while transcript/workspace resolution continues |
| Session idle | Hollow accent outlined mark on the selected idle conversation only; it is the manual pending toggle at rest. An unselected unmarked row shows no mark and leaves the 24px gutter empty |
| Session pending (manual) | Static yellow filled mark after the user marks the row, shown whether or not that row is selected; no halo, no animation; device-local preference that survives a run, opening the session, refresh, and relaunch |
| Session in progress | Orange filled dot with an externally visible halo that animates only while the turn runs; the static halo remains under reduced motion; running outranks the manual mark without clearing it |
| Session completed | Green check mark from the latest unread task notification, also on the selected row |
| Session failed | Red circled alert mark from the latest unread task notification, also on the selected row |
| Session permission | Purple dot with two pulse cycles from a pending tool approval; it outranks every other status |
| Session outcomes acknowledged | Opening the row clears its unread outcome mark and marks the matching task notification read |
| Hover row | Project headers and all conversation rows share one full-row `--ds-bg-hover` surface, radius and transition; selected conversation fill takes precedence |
| Current workspace | Project header shows the workspace dot, never a persistent selection fill; topbar follows that workspace; composer exposes no workspace identity |
| Navigation selection | Only the selected conversation on the chat page uses `--ds-bg-active`, including pinned and standalone rows; folding its group never transfers selection to the header. No conversation or a non-chat page means no selected conversation row |
| Keyboard focus | The focused control keeps its visible outline; the project title stays transparent and independent action buttons retain their own hover feedback |
| Collapsed project | Header remains visible; unpinned child conversations are hidden; global pins remain visible |
| Archived row | Hidden by default; visible in the explicit archived view |
| No retained project | Compact Open project entry; standalone Sessions rows remain available |
| Empty group | Muted one-line empty state; group create action remains available |
| Default session title | New task/New chat (localized where applicable) until the first prompt, the user, or an installed title plugin sets one |
| First prompt title | A normalized 48-character prompt fallback appears immediately and is stored as a still-replaceable automatic title |
| Plugin-generated session title | A title plugin may replace that automatic title after the first completed turn when its permission is granted |
| Manual session title | User-defined title remains stable across refresh and renderer restart; automatic titles (local fallback or plugin) never overwrite it |
| Footer idle | Transparent 58px band; build and action controls remain visually quiet |
| Footer hover/focus | Only the targeted control receives the semantic hover/focus treatment |
| Profile menu open | Profile trigger is active; 280px menu opens 8px above the footer |

### 3.5 Interactions

- Click the project directory row (chevron, folder, label, or remaining
  disclosure hit area): activate its path when necessary, then toggle only
  that project's conversation group; retain the other project groups
- Click the session status mark: the hollow mark on the selected idle conversation
  and the yellow marked state on any row toggle the device-local manual pending
  mark, with `aria-pressed`, a localized accessible name, and Enter/Space
  activation. It never selects the row and never starts a row drag. An
  unselected unmarked row renders no status element, so a click in its gutter
  belongs to the row. Permission, in-progress, and unread-outcome marks are not
  controls: the click belongs to the row exactly as it does on the title, so it
  selects that conversation and acknowledges only its own unread outcome, and
  it never toggles the manual flag.
- Click session: activate its bound project when necessary and switch the active
  session. A destination that still has a retained pane (warm switch) is revealed
  immediately with its own content and its own scroll position, so the first
  painted frame is already correct — no dim, no skeleton, no transcript remount.
  If that destination is still running or still holds a completed reply the
  durable page has not caught up to, the warm frame uses its latest
  renderer-owned live snapshot and later durable revalidation cannot roll the
  partial or just-finished reply back or move the newest user/assistant rows
  out of chronological order by appending a longer live history after the
  bounded durable page (D317, D324). A destination with no retained pane (cold switch) leaves
  the currently visible
  pane showing its own session until the destination commits; only a thin
  progress track marks the wait, and the composer stays non-interactive until the
  visible pane is the active session. No transcript is ever dimmed, and no stale
  transcript is relabeled with the destination session id. First activation of a
  session settles at its newest turn without flashing the transcript top; a
  revisited pane returns to the position the user left, and a pane still pinned
  re-anchors to the bottom (ADR 0137).
- Hovering a session row for 120ms or keyboard-focusing it starts one coalesced
  transcript prefetch. Selection reuses an in-flight or recent cached result,
  revalidates it in the background, and never waits for an older superseded
  session read before starting the latest read.
- On Windows/Linux, click the PI-Desktop brand to return the main pane to the
  chat home while preserving the active conversation and workspace; macOS
  intentionally omits this brand control from the sidebar header
- Click the footer Settings, Extensions, and Scheduled icons to present the one
  secondary window on that destination; clicking the presented one toggles it
  closed instead of recording a history entry. The pressed state reflects the
  presented destination and the localized label remains available on
  hover/focus.
- These footer buttons share the window's single dismissal path (floating
  close control, scrim, Escape) and never traverse conversation history. The chat
  shell stays mounted behind the window, so no back action or return
  destination is tracked. Both footer destination buttons report their active
  state to assistive technology.
- Switching destinations keeps the Extensions plate mounted, so its
  Installed/Marketplace tab, both search inputs, and category filter survive.
  Detail/settings/permission dialogs, transient menus, and pending-operation UI
  follow their own open state. A retained plate is inert and detached from
  pointer input while another destination is presented, and an operation
  already in flight still completes and reports through the normal toast
  channel; this is not a hidden live workbench or durable preference across
  application restart.
- Plugin detail, settings, permission-review, template, and install-progress
  surfaces are viewport-wide overlays. Their backdrops and surfaces mount on
  `#pi-desktop-overlays`, outside the route scroll container and sidebar
  stacking contexts, so an expanded sidebar cannot cover the surface or its
  close/cancel controls.
- The footer action group stays on the left and the build/version chip stays
  right-aligned; clicking the chip checks for updates or opens the available
  release in Settings
- Click Collapse sidebar at the right of the header row to collapse the sidebar.
  Global search opens from the conversation topbar, shortcuts, and application
  menu; the expanded sidebar header does not host a search control
- Drag the expanded sidebar's right edge to adjust its width. The main pane
  reflows continuously, the press position remains anchored, and the final
  width is saved on release. Focus the edge handle and use ArrowLeft/Right,
  Home, or End for keyboard resizing; Escape cancels an active pointer resize.
  Double-click the handle to restore the default 275px width, clamped by the
  live three-column budget so the reset never breaches the MainChat floor.
- Click the viewport-fixed work-panel toggle to reveal or hide the panel
  without deleting tabs; the work-panel header keeps its tab strip and fixed `+`
  menu, while each tab owns resource closing
- Click the `Projects` heading folder-plus action: open the Create project
  dialog. The dialog accepts an optional project name and one or more local
  folders, lists every selected folder with a remove action, and marks the
  first folder as Primary. The name field seeds from the picked source until
  the user types their own name: the first selected folder names a local pick
  and the repository name names a git checkout. Create falls back to the same
  derived name, so an empty name field never blocks creation. Creation makes
  one logical project group: the primary folder is activated and names the
  group, while every other selected folder is retained as a group root and is
  shown in Project archive details, not as an open project tab. Group chats,
  instructions, and memory use the same group identity. If a local selection
  contains exactly one root already owned by a durable group, Create reopens
  that group at its primary root instead of creating a duplicate group; this
  applies when the group was closed from the sidebar. A multi-folder selection
  that overlaps an existing group remains subject to host duplicate-root
  validation. A source selector
  offers This computer and Git repository: the git source swaps the folder
  list for a repository URL field plus a clone destination row and creates
  the project by cloning into the chosen folder first. The dialog follows
  the shell's neutral gray surfaces, with a 480px maximum width,
  `--radius-lg-plus` (18px) corners, and the shared `--ds-shadow-dialog`
  elevation. Its compact type hierarchy uses `--text-lg` for the title,
  `--text-base` for the name field, and `--text-sm-plus` or smaller for labels
  and metadata. The header and action row use the shared 18px dialog gutter,
  while distinct sections use a 16px gap and shared button/input metrics. One
  Create project title leads into an explicitly labeled filled name field and
  the workspace list with a softly filled Add folder action; the field does not
  repeat its label as placeholder text and uses the shared field well plus the
  accent-tinted focus ring, not an outline stroke. Edit project reuses the same
  surface, loads the host-owned group, allows the name and folders to be
  adjusted, keeps the Primary folder first and non-removable, and rejects
  removal of a folder that still owns chats. Every other folder row carries a
  Set as Primary action that promotes it: the row moves to the top, the Primary
  tag moves with it, and the host stores the promoted folder as the group's
  primary root on save. A remote project keeps its host-owned binding and shows
  no promotion action. Background session or run-status updates
  must preserve unsaved name, folder, and primary edits in the open editor.
  Git repository as equal filled tiles without strokes (D297); the active source
  uses a deeper tile, not a selected border. A repository URL reuses the clone
  rules of ADR 0247 and its checkout becomes the primary root of the same group.
  Repeated clicks on Add folder or the clone destination while a native folder
  picker is open are ignored; only one project folder picker can be active.
  The dialog does not add explanatory copy for durable memory or multi-selection.
  The surface has no outer stroke, section rules, footer divider, source-option
  stroke, field stroke, or dashed picker border. The action row stays fixed
  while the content scrolls; narrow
  windows retain a single column and reachable actions. Light and dark themes
  preserve readable filled surfaces and visible keyboard focus, and transitions
  respect reduced motion.
- Right-click the `Projects` heading or empty project-list chrome: open a
  single-item create menu that runs the same Create project dialog action
- Click project `+`: activate that project, then select its most recent empty
  session or create a durable empty session bound to its exact path
- Click the `Sessions` heading message-plus action: clear the workspace, then
  select the most recent empty temporary session or create a durable empty one
- Sessions and Projects heading actions reveal together when their toolbar is
  hovered or keyboard-focused; the controls remain keyboard-reachable while
  visually hidden at rest
- Right-click the `Sessions` heading or empty standalone-list chrome: open a
  single-item create menu that applies the same temporary-group reuse rule
- Project overflow: open folder, rename, pin/unpin, archive/restore, close
  retained tab. Project activation remains on the directory row rather than
  in its overflow menu. Rename edits the local display name only; open folder
  reveals the project directory in the system file manager for the selected
  project row.
- Conversation overflow: pin/unpin, archive/restore, Create branch, Copy
  conversation link, delete. Create branch is disabled while that conversation
  is running; success activates the independent child session and focuses the
  composer. Copy conversation link is offered to every reader (§20B). When
  developer mode is on, the menu also offers Copy conversation ID (clipboard)
  and Open session path (the session scratch directory in the system file
  manager).
- Pinned conversations appear once in a global section above Sessions and
  Projects, independent of date buckets, project collapse, retained tabs, and
  each project's ten-row history limit. Each pin shows its project display
  name (full path on hover), or Temporary space for a path-less conversation.
  The section is omitted when empty and scrolls within `min(233px, 30vh)` when
  needed. Its rows reuse normal selection, status, hover, and overflow actions.
- Pinning moves the existing row into that section; unpinning returns it to
  normal project or temporary history, subject to existing folding and closed
  tab visibility. Keyboard focus follows the relocated row's overflow control,
  or returns to the Sessions sort control if the row becomes hidden. Archived
  conversations and pins in archived projects stay hidden until Show archived
  is enabled. Closing a project does not remove its global pins.
- The `Sessions` toolbar places the sort button before the message-plus New Chat
  control. The sort menu and every other body-level sidebar menu remain
  content-sized and open 4px to the right of their trigger or pointer. Their
  left edge never flips to the trigger's left side; the surface has a viewport
  width cap for narrow windows. The menu carries a **Sessions** group (Created
  date, Oldest first, Name, plus a checked Manual order row while a dragged
  order is in effect) and a **Projects** group (Recently opened, Created date,
  Oldest first, Name, plus its own checked Manual order row), followed by the
  Show archived toggle. Each group changes only its own order and neither
  offers a way to restore defaults; activity no longer reorders rows, and the
  chosen session sort orders global pins internally without date headers.
  Dragging a session row draws a 2px accent line on the row it will land
  against, inside its own list only. Pinned projects still precede unpinned
  projects within the project sort, and the default project order follows the
  retained tabs the user registered rather than conversation activity. That
  order is append-only: selecting a conversation, clicking a directory title,
  opening a row in the Projects index, or restoring an archived project all
  activate the project without moving any existing group, and only a project
  the sidebar did not hold yet — a created, cloned, or dropped folder — is
  appended and therefore renders at the most recent position. The same rule
  governs the Projects index and the home project switcher: an existing project
  keeps the ordering time it was registered with, so only a new project opens
  at the top.
  Project rows have no reorder grip. Pressing the project title and moving
  8px starts a pointer reorder and selects the persisted `manual` project order without changing the session sort.
- When a session hover card is revealed for the active project, the renderer
  re-reads the host workspace metadata before displaying the card so an
  externally changed Git branch is current. This refresh does not activate a
  project or change the selected conversation; if the read is unavailable, the
  last cached branch remains usable.
- Collaboration creator and created-session links in the hover card show a
  localized running indicator only while the referenced session has an active
  runtime; non-running related sessions remain title-only.
- Project groups use compact vertical spacing so adjacent directories and
  conversation rows read as one dense navigation list rather than detached
  cards. Directory `+` and overflow actions remain hidden until hover or
  keyboard focus, without changing the directory label's position.
- Sidebar toggle: expanded-header icon + keyboard shortcut; the
  collapsed main titlebar retains an Expand sidebar icon; the work-panel
  toggle stays viewport-fixed in the window's top-right corner on every route
  and behind a presented secondary window
- Click the local profile trigger: open or close the identity menu containing
  Settings, Logs, and Theme
- Click the footer bell: open or close the durable notification inbox

### 3.6 Accessibility

- Projects and Sessions headings have localized names; each disclosure and
  create action has a scope-specific accessible name
- Under `lang=zh-CN`, section labels keep normal tracking and skip
  `text-transform: uppercase` so two-glyph labels are not letter-spaced apart
- Session groups use semantic `section` containers
- Active session: `aria-current="true"`
- Every visible session indicator has a localized accessible name and tooltip;
  color is reinforced by ring, dot, check, or alert geometry
- Project directory rows expose `aria-expanded` and `aria-controls`; menu
  check/radio items expose `aria-checked`
- Hover-hidden section and project actions remain in the tab order and reveal
  through `:focus-within`; keyboard focus never depends on pointer hover
- Each project title exposes `aria-grabbed` during a reorder drag and
  ArrowUp/ArrowDown keyboard reordering; there is no separate grip control
- Collapsed state: each icon has `aria-label` with session title
- Keyboard: arrow keys navigate session list
- Footer Settings, Plugins, and notification controls expose localized
  accessible names and visible focus treatment
- The profile trigger exposes `aria-haspopup="menu"` and its expanded state;
  the menu has a stable accessible relationship to the trigger
- The notification trigger has a localized accessible name containing the
  unread count, exposes `aria-expanded`/`aria-controls`, and never relies on
  the badge color alone
- Profile and notification popovers portal to `document.body` with fixed
  positioning so the main chat pane cannot paint over them; the Settings font
  picker menu uses the same body-level floating layer and clamps to the
  viewport. The work-panel `+` action is not a floating layer: it creates a
  New launcher tab in the panel body;
  the font list is windowed (fixed row heights with absolute positioning,
  overscan buffer, and an exact-offset scroll-into-view, mirroring the
  virtual-scroller pattern DBX uses for its data grid) so only the visible
  slice of a long system list is ever in the DOM, and the menu reposition
  handler ignores scrolls inside the list, keeping the picker responsive when
  opened and scrolled


### 3.7 Brand and icon contract

- The visible shell name is `PI-Desktop`; Codex is not used as the renderer
  identity.
- A control with no label states `.icon-btn-square`, which pins both axes to
  `--ds-control-size` (28px). `.icon-btn` on its own takes its width from its
  glyph plus 8px of side padding — right for a label-driven pill, wrong for a
  control that carries no label — which is why the sidebar collapse control, the
  conversation topbar toggle, and the composer's add/enhance/undo controls all
  render the same 28px square target as the topbar and work-panel actions
  instead of a wider-than-tall pill.
- `BrandLogo` imports the renderer-sized marks derived from the canonical
  masters through Vite: `src/assets/brand/logo-light.png` for light mode and
  `src/assets/brand/logo-dark.png` for dark mode (192x192, covering the 64 px
  splash at 3x; ADR 0125). The component subscribes to
  `document.documentElement[data-theme]` via a `MutationObserver` and swaps the
  source at runtime for the sidebar and startup splash without a reload. The
  empty-home hero uses `HomeMascotLogo` as a 100px eight-frame GIF. Light and
  dark themes each have a dedicated GIF plus still PNG. CSS follows
  `document.documentElement[data-theme]` without a reload; anything other than
  `light` uses the dark artwork. The mascot loops a processed wave with a
  short idle hold on the first frame. Playback is native to the GIF and does
  not change on pointer hover; reduced motion swaps to the matching still
  first-frame PNG. The expanded/collapsed sidebar remains 20px/18px and the
  startup splash 64px.
  Home and thread-docked composer prompt rows do not render a leading brand
  icon.
- Project and Temporary session creation controls render the dedicated
  message-plus session icon. Generic
  `IconPlus` remains reserved for adding non-session entities.
- Icons are decorative when a localized text label or accessible name is
  present; click, keyboard, and focus behavior remain unchanged. Every
  icon-only action must also expose that localized purpose on hover and focus:
  use the native `title` together with `aria-label`, or the existing themed
  `data-tip` pattern when a custom tooltip is required.
- The expanded sidebar brand is a localized button with a 20px logo and the
  shell name on Windows/Linux; pointer or keyboard activation navigates to the
  chat home. macOS hides this brand and right-aligns Collapse sidebar in the
  same 46px row as the native traffic lights. Fullscreen keeps the brand hidden
  while reclaiming the native-chrome padding.

### 3.8 MVP constraints

- Global search opens from the conversation topbar, keyboard shortcuts, and
  the application menu; the expanded sidebar header does not host a search
  control
- Project drag/manual reorder is renderer-local and changes presentation only;
  it never moves an on-disk directory or changes the host-selected workspace
- Project tabs do not create another host workspace or a second main pane

### 3.9 Project group contract

Each retained project is one labeled `section` keyed by normalized full path.
The header owns project-level controls; the child list owns conversation-level
controls.

| Element | Contract |
|---|---|
| Group root | localized project name; hover and keyboard focus expose the full path in a portaled tooltip plus an accessible description without changing row geometry |
| Directory disclosure | single full-row target with `aria-expanded` / `aria-controls`; toggles collapse only and never activates a project, archives, or moves project focus (UI navigation only) |
| Project pin | presentation priority only; no host row deletion/move |
| Project reorder | press-and-move on the title (8px), or ArrowUp/ArrowDown on that title, writes contiguous normalized-path order to sidebar preferences; accent insertion line; no visible grip |
| Project archive | omitted from default view; restorable from archived view |
| Project delete | the row-menu danger action always opens a confirmation dialog naming the project and session count; X, Cancel, Escape, and backdrop dismiss without changes; explicit confirmation stops listed running sessions before removing the durable project row, owned sessions/transcripts, and project memory; the folder is never deleted; deleting a root of a stored multi-folder project group is refused until the root is detached through Edit project. Chats on a detached root remain available as a standalone project. A path the host no longer knows is still removed from the list. |
| Project memory | row-menu editor reads and saves a compact list of titled or untitled memory cards for the exact project path; cards can be added, edited, and removed, the context is available in later chats, and it is never a higher-priority instruction |
| Session list | exact-path matches only; no basename grouping; the latest ten unpinned sessions appear initially, Load more reveals the remaining history, and collapsing the project clears that expanded-list state so the next expansion returns to the initial ten |
| Active group | exactly one group reflects project focus: the project of the session on screen (focused pane, then active session). The stored workspace is only a fallback creation target and host-sync cache when no session is open; it is never focus itself. A temporary or remote session on screen means no project is current. Opening/creating/selecting a session moves focus; collapse, ProjectsPage Open, folder drops, clone/create groups, plugin creation, and host syncs without a session selection are UI focus only and never move it or evict the open session. Flows that create or open a session immediately after the group action (for example the home switcher's clone/pick-folder-then-create and ProjectsPage start-task) move focus by that creation, per the norm above — the group action alone never does. Archiving the focused session's project releases that session from the open panes, so focus falls to the next still-open session or none; no blank session is manufactured elsewhere |
| Task state | Permission, in-progress, completed, failed, manual pending, and the selected idle mark update by session without replacing the visible transcript; precedence is permission, in-progress, terminal outcome, manual pending, then the selected idle mark |

### 3.10 Local profile footer contract

The expanded sidebar ends with a WorkBuddy-inspired local identity cluster.
It borrows the compact avatar-and-actions grammar without implying a cloud
account, subscription, or collaboration backend.

| Element | Contract |
|---|---|
| Footer band | `58px` high, transparent, no top separator; remains outside the scrollable project/session region |
| Profile trigger | `44px` high, flexible width, rounded hover target; opens the profile menu |
| User glyph | `30px` circular local-user glyph; decorative when the text label names the control |
| Identity copy | Primary `Custom`; secondary `Local profile` or localized `本地配置`; two lines truncate independently |
| Chevron | Trailing disclosure indicator; reflects the menu's open state without motion when reduced motion is requested |
| Notification shortcut | Separate `32px` square Bell target with unread badge; opens the durable inbox above and to the right of the footer |
| Profile menu | `280px` wide, bottom anchored `8px` above the footer; opaque elevated surface |
| Identity header | Repeats the glyph and two-line local identity; non-interactive |
| Menu actions | Divider, then Settings, Logs, and Theme in that order; Theme retains its current-value metadata |

---

## 4. MainChat

### 4.1 Purpose

Primary chat area containing ChatTranscript and Composer. Scrollable, focused
reading surface of the workstation.

### 4.2 Anatomy

```text
+--------------------------------------+
| ChatTranscript (scrollable, flex-1)  |
|   MessageBubble (user/assistant)     |
|   ToolCallCard                       |
|   InlineReviewCard · M App.tsx +8 −2 |
|   PermissionCard                     |
|   ...                                |
+--------------------------------------+
| Composer (docked in thread view;     |
| bottom-reserved on empty home, D204) |
+--------------------------------------+
```

### 4.3 Layout

- Background: bg-primary
- Max content width: 760px default, user-resizable (D439); assistant rows follow the band. User plates stay `min(82%, 600px)`.
- Each process, activity group, delegation card, and single tool row spans the
  conversation band. A tool row uses one full-width disclosure header button
  with an ellipsizing identity, trailing decorative caret inside that button,
  and `aria-expanded`/`aria-controls` state; it does not render a second caret
  control or a separate caret row. Recognized built-in tools keep a stable
  localized action identity (Read, Write, Edit, Run, and so on) in every
  lifecycle state; provider, MCP, and plugin tools keep their formatted names.
  Content inside a delegation card and its dock process is width-aware and wraps
  long task, path, command, and answer text.
- The transcript keeps one stable scrollbar gutter on the trailing edge. It
  never reserves a matching left gutter, so the minimap and first message do
  not leave a decorative blank strip beside the session.
- Continue remains available after a terminal parent error (including HTTP 429)
  even if leftover subagents were still running; those delegates are aborted
  and must not leave the session `AGENT_BUSY` (D352).
- Scroll behavior: auto-scroll to bottom on new message while pinned; the first
  upward manual movement pauses auto-scroll without a snap-back; send / retry /
  regenerate re-pins and positions the latest content during the layout phase,
  before the next painted frame, then keeps following streamed content
- Follow release is gesture-gated: only scroll events preceded by a user
  scroll input (wheel / trackpad / touch / scrollbar / keyboard) release
  follow. Layout clamps that fire after a follow `scrollTo` — the composer
  collapses when the draft clears, indicator rows mount or unmount — are
  re-baselined and never cancel follow, so a pinned send stays at the latest
  turn even when the bottom reserve changes mid-turn
- The tail runtime status owns one reserved lane. The transcript reserves the
  height of a single `Working…` / planning / run-activity row for the whole
  running turn, so the status appearing between two tool rows, or clearing when
  the model answers, cannot change the content height and move the rows the user
  is already reading. The lane stays reserved, empty, and invisible while a
  concrete row, a permission card, or the answer owns the tail; after the
  status clears the slot is still reserved, and an idle transcript renders no
  lane at all so its layout is unchanged
- Destination entry uses one short opacity/translate transition. Streaming
  updates occur inside the mounted surface and never replay this transition.
- A pane bounds its own first commit to the newest entries and mounts the
  remaining history on the next frame. Because the first commit belongs to one
  pane, it happens when that session is first opened, not on every switch back to
  it. Both commits must present the transcript at the same position, and the
  expansion re-anchors the bottom during its own layout phase; correcting a
  guessed height after paint is visible as the transcript jumping, so it is not
  permitted. A user who scrolls up during the bounded frame keeps that position,
  and the pane keeps it across later switches. When the first commit is bounded,
  an opaque skeleton veil covers the scroller from that same commit until the
  scroller geometry has held still for consecutive frames (600ms cap), then
  fades out; the composer stays visible and usable above it (D287). A pane whose
  first paint is empty enters that cover in the layout phase of the commit that
  mounts the long page its own read lands, so no frame presents those rows
  uncovered. While the pane is still establishing its first position the cover
  may wait for an in-flight initial fill, but never past the same 600ms cap,
  measured from when the cover started and not restarted per frame: rows that
  already loaded are revealed even if that read never settles.
- The transcript's bottom reserve is **height-aware**, not a fixed gap. The
  docked composer measures its real rendered height (it grows with multi-line
  drafts) and publishes it as the `--composer-dock-height` custom property on
  `:root`; `.thread-content` reserves `calc(var(--composer-dock-height) + 16px)`
  so the last message sits ~16px above the box and is never overlapped even as
  the draft grows. `.jump-latest-btn` and `.minimap-rail` anchor to the same
  variable so they stay just above the composer.

### Turn process and thinking display

Both Detailed and Compact project each loaded assistant turn into one whole-process
disclosure containing reasoning, tools, hosted searches and intermediate assistant
text in transcript order. The trailing answer streams outside that disclosure;
later activity can reclassify provisional answer text into the process without
changing the stored message. Assistant errors and stopped trailing partial answers
also stay outside it. User/system messages and compaction boundaries are unchanged.

Within the process, an ordinary activity group represents one contiguous
tool/search/thinking segment between progress paragraphs, and that segment draws
no fold of its own: the whole-process header is the one disclosure above the rows,
so an open process shows its work with every row keeping its own detail
disclosure. Compact-hidden thinking never creates an empty wrapper, and a `Task`
delegation card is a row of that same group: the process group, and not a second
container, holds delegated work.

The process's own runtime footer never restates an aggregate wait for delegated
work: the Composer subagent dock already owns each live child's status, so a
`waiting-subagents` phase draws no footer row at all, while the parent's own
starting, waiting-for-model, preparation, compaction, recovery, retry and error
rows keep rendering in full.

The reasoning a turn emits immediately before its closing prose is presented as
its own row before that prose instead of staying inside the tool segment it was
grouped with, and it folds like any other reasoning row. The move only changes
where that leaf is read: the stored transcript order the model produced is
unchanged.

A collapsed reasoning row states the localized `Thinking` label and one line of
the message's own opening: its leading Markdown heading, a line that is nothing
but one bold span, or otherwise its opening paragraph, with the presentation
removed and the words kept (emphasis, inline code, link labels, image alt text).
That line is muted proportional body text, ellipsized on narrow widths, and it is
not a generated summary. It never follows the newest line, so it stays in place
while the rest of the reasoning streams, and it is recomputed from the message it
is given rather than cached. Opening the row replaces the line with the full
Markdown body so its first sentence is never read twice; reasoning with no
visible text draws the label alone, and Compact keeps only its active indicator.

Both modes open every whole-process disclosure by default, for the live turn and
for history alike, and a settling turn never closes one. An explicit user choice
remains authoritative: a process the reader collapsed stays collapsed and one the
reader opened stays open, across later streaming updates and the
active-to-completed transition. The ordinary group owning the active execution
segment starts open, then closes on completion only if untouched; other completed
groups start closed.
Group headers summarize count, running state and issue count without treating a
failed child as a failed turn.

Tool, hosted-search and plan rows stay header rows until the user opens them;
an open process never expands one by itself. The one payload that opens with the
turn is the `TodoWrite` checklist, because its checklist is the work the reader is
watching, and the reader's collapse choice for that row survives later streaming
updates. Compact keeps all tool/search payloads closed and suppresses reasoning
text and excerpts; only its active thinking indicator remains.

   The leading icon of a tool, thinking, or hosted-search row carries a muted
 category tint for four colored groups: muted blue for 查阅 knowledge (read,
 list, search), muted teal for 网页访问 web access (fetch, browser,
 provider-hosted search), warm gold for 创作 creation (write, edit, image),
 and muted sage for 执行与自动化 execution and automation (run, schedule,
 and user-configured MCP tools). The 系统工具 system group stays on the
 neutral muted ink: thinking (full and compact), skill, context, todo, mode,
 fork, delegate, toolSearch, and the generic `use` action with unknown or
 generic plugin tools — as does the Task card avatar. Only the recognizable
 user MCP namespace (`mcp_<server>_<tool>` per the plugin-SDK
 userMcpToolName contract) takes the execution sage, even when its derived
 action is read, fetch, or run; plugin-embedded MCP shares the generic
 `plugin_` shape and keeps existing handling. The
 run action renders a boxed terminal glyph (a rectangle around `>_`). Only
 the icon ink or glyph differs — names, summaries, state markers,
 disclosure, and animation behavior are unchanged — and the tint holds across
 completion, hover, expanded, compact, and preparing states via theme-aware
 `--ds-activity-*` tokens with dark and light values.

Parallel tool calls keep their announcement order from preparing through
running to completion and across durable refreshes: a call announced second
stays second even when it starts or finishes first. A durable page that
persists calls in start or finish order never reorders rows the transcript
already showed; durable values stay authoritative, only shared positions are
preserved.

The explicit thinking phase owns the active indicator. A row whose
`thinkingStatus` is `complete` stays still even while its assistant message
still streams — after a tool, after reply text, or with nothing following it
at all — and a row whose phase is `streaming` breathes while the turn is
active. The phase names what the model is generating, not which reasoning
blocks are still open: it turns `complete` as soon as real reply text or a tool
call starts streaming, even when the provider never closes its thinking block,
and only a newer thinking frame makes it breathe again. Rows that predate
the phase field (restored history, legacy frames) keep the documented fallback:
a streaming, content-free row breathes. Delegate rows follow the same rule.
Later transcript activity and the newest tool row never stand in for the phase.

Whole process and item are independent controls. Closing the process keeps
descendant choices and reopening restores them; opening it never expands all
children. User interaction with a child claims the process without toggling it,
so completion cannot close around opened, focused or selected content. Choices use
stable turn/item identities and remain while the retained session pane lives,
including mode changes and row remounts; pane eviction, deletion or renderer restart
reapplies defaults rather than persisting disclosure state to messages or settings.

Search/navigation reveals the process that owns the named message, and applies
each reveal request once. Item-level targeting is not part
of this change. Compact reasoning stays hidden until
the user selects Detailed. Permission, question, plan/goal approval and other
pending action cards remain reachable outside a hidden process. See
[ADR turn-process-and-thinking-display](../../adr/turn-process-and-thinking-display.md).

### 4.4 States

| State | Behavior |
|---|---|
| Empty | Restrained hero + optional onboarding checklist in a scrollable content region, with a bottom-reserved home composer and no starter-card or contextual quick-action layer (D111/D204/D206). An open project underlines the project name, including before its first session exists; the control opens a searchable switcher of the sidebar's open projects, with clone-git-project and open-project actions. |
| Streaming | Auto-scroll follows while pinned; new tokens append |
| Active progress | Immediately after send, before the first assistant or tool event, a compact localized `Working…` status with elapsed time appears inline. Its model elapsed labels use the carried-unit format in §9.1. When the runtime names a quiet interval, that same row identifies starting, waiting for the model, preparing the next request, compacting context, recovering an empty response, retrying. A running runtime-owned handoff summary attempt does not ride this row: it emits its own `handoff_activity` event and draws its own activity node (ADR 0360), stating the attempt's real generation, attempt and limit, and terminal settlement. A `waiting-subagents` phase draws no row here: the Composer's session-wide subagent dock (§9.9) already lists every live child's status and elapsed time, so the transcript never restates that aggregate wait. It remains visible through thinking, tool execution, completed-tool gaps, and partial answers until the turn ends. Runtime phases take precedence over the Planning/Goal or Working fallback. Pending permissions and questions suppress the row (historical: plan/goal approvals also suppressed it before removal); history reading never shows live status; no large generic progress card is rendered. The row lives in the reserved tail lane, so it appears and clears mid-turn without changing the transcript's content height. A retrying row remains compact at rest; hovering or focusing it reveals an error-styled tooltip with the localized error summary, stable code/HTTP status, and bounded provider message. The tooltip mixes the error tint over `--ds-bg-elevated-opaque` so transcript text does not show through. |
| Turn outcome | After a failed turn, a session-scoped recovery card summarizes the interruption and tool evidence. Completed turns use the existing transcript and message-scoped InlineReviewCard without an extra success card; failed turns can continue through one localized prompt without losing the transcript. |
| Session switch | A first-opened session paints at its latest record; a revisited pane paints at its own retained position. Bounded first commit and full-history expansion show the same position: no post-paint height correction may shift the visible rows, in either direction |
| Turn start (send / retry / regenerate) | Re-pins and positions the latest content before paint, even if the user had scrolled up; the later persisted user-message event does not flash the transcript at its top, and the composer collapse / indicator layout clamps during the send never release follow mode |
| Idle (after stream) | Auto-scroll unlocked; user can scroll freely |
| Message-scoped review snapshot | Each successful workspace Write/Edit tool row is followed by one compact InlineReviewCard carrying that message's added/modified/deleted status and explicit addition/deletion totals. It renders as a single flat list row on the tool-row rhythm — disclosure caret, Git-style status letter (`A`/`M`/`D`), path, addition/deletion counts — with no card border, status rail, icon plate, or status pill; hover fill is the only row chrome, and a rolled-back change is struck through. Its hunks sit behind an expandable disclosure: every review card (inline and in the Review tab) is collapsed by default, and the user expands it on demand. The card remains after a Git commit, never becomes a bottom/global entry, and offers hash-guarded rollback without leaking into another session's transcript. |
| Review tab: one row per file | The panel's list is the session's net change, not one row per tool call: one row per file the conversation touched, comparing the bytes recorded just before the conversation first modified that file with the working tree as it is now. Repeated edits to a file collapse into that one row, and a file restored to its recorded bytes is not listed. The summary bar states the changed-file count plus the summed net `+`/`−`; a file the host could not count contributes no number, so the totals become a lower bound and the row itself names the reason. A row expands to its net hunks and one file-level rollback that restores the first recorded bytes under the same post-tool hash guard as a per-tool rollback. |

### 4.5 Accessibility

- `role="log"` for transcript container
- `aria-live="polite"` on transcript for new message announcements
- Scroll-to-bottom button appears when user scrolls up during stream
- InlineReviewCard uses a native button with `aria-expanded` and
  `aria-controls`. Its localized accessible name includes the path, status,
  addition count, and deletion count — and the rolled-back state, which the row
  otherwise shows only as a strikethrough; the visible text and color are not
  the only status signal (the row carries a Git-style status letter). A review
  row whose change the host could not count names that state instead of reading
  "0 additions, 0 deletions", and the Review tab's summary labels a lower-bound
  total so partial evidence is never presented as an exact one.
- Empty-home task entry starts in the always-visible bottom composer. There is
  no starter-card or contextual quick-action layer between the hero and
  composer.
- The failed-turn recovery card is a labelled `role="status"` region with
  one explicit **Continue** action. It uses icon geometry plus text, never color
  alone. Continue sends the current locale's continuation prompt as a new user
  turn in the same session; no Regenerate action is present. Completed turns do
  not render this card.

### 4.6 MVP constraints

- No split-pane chat (single thread)
- No markdown editor preview split

---

## 5. WorkPanel

> Replaces the former ContextPanel overlay. The workspace/model/status
> summary it carried lives in the composer chips and Settings.

### 5.1 Purpose

Docked right work column for inspecting and steering the agent's workspace.
Launchable surfaces are the host-owned Review row and plugin views (ADR 0104),
including the vendored file manager `pi.file-manager` (project browsing and
editing) and bundled `pi.browser`
(work-panel browser chrome; the guest page stays host-owned, ADR 0170). File
resources are *artifact* surfaces: the host renders them, but the conversation
opens them, so they are absent from the launcher. There is no interactive
terminal surface; agent Bash output remains in the transcript.

### 5.2 Anatomy

```text
+---------------------------------------+
| [◫ App.tsx] [▤ Files]       | [+]     |  header, 46px
+---------------------------------------+
| scrollable tab strip        | fixed + |
|   x closes; middle click    | new page |
+---------------------------------------+
| Active resource body                  |
|  Review: one row per changed file    |
|  Browser: plugin chrome + host guest  |
|  File: viewer for a transcript file   |
|  Plugin view: the plugin's own page   |
|  no resource: empty state + tool list |
+---------------------------------------+
 ▌ active tab              • open, inactive
^ 10px transparent resize hit area on the left edge
```

The header is a single-row `tablist` that scrolls horizontally and never wraps.
Each open New launcher, Review, file, or plugin view is one tab with an icon, a
single-line ellipsized label, and a close button: the active tab always shows
its `×`, and every other tab shows it on hover or focus. A tab keeps a stable
72px–180px width so labels never collapse into each other, the complete title
and path stay available through the tab's hover title, and the strip fades at an
edge where it continues past the viewport. A touchpad's horizontal gesture
scrolls the row natively, while a plain vertical wheel or `Shift`+wheel over the
strip moves that same row instead of the page. The selected tab is revealed when
it opens, when selection changes, and while the dock's width animation settles —
but a wheel gesture hands the row to the user, and later layout changes then
never take it back. Middle-click closes a tab; right-click or `Shift`+`F10`
opens one shared tab menu with close, close others, close to the right, and
close all — there is no separate all-tabs list. The `+` button sits outside the
scroller in a fixed right action lane beside maximize and the viewport-fixed
toggle, so no action ever overlaps a tab and the strip never scrolls under them.
Clicking `+` creates and activates a unique New launcher tab. The launcher body
contains host-owned Review followed by every in-scope `contributes.views` entry
as buttons; Files and Browser are not hardcoded in the renderer (ADR 0104).
the renderer (ADR 0104). The header reserves a tokenized 44px right-side safe
lane for the viewport-fixed work-panel toggle: the 28px control, its 12px
viewport inset, and the header's own 4px control gap
(`--ds-work-panel-control-gap`). That one gap spaces the whole row — the tab
strip to the action group, `+` to maximize, and maximize to the viewport-fixed
toggle — so the three panel buttons read as one group instead of a rail behind
a divider. Because maximize sits between them, the `+` trigger still keeps a
distinct hit target with more than 24px of visual gap on every supported
platform. All three are the same control as every other chrome icon: 28px
square with a transparent seat, so the header reads as quiet icons rather than
filled squares. `+` and maximize take their geometry and hover wash from the
shared chrome-control group in `chrome.css`, not from a rule of their own, and
the viewport-fixed toggle's `aria-pressed` state changes ink and glyph only —
never a background or a raised shadow.

With no resource the body remains open and becomes a concise **New** launcher.
An explicit New tab uses the same data-driven tool list, so selecting a row
replaces that launcher tab with the destination or activates the existing
singleton without duplicating it:

```text
+---------------------------------------+
|                 New                   |  launcher title
|        ◫ Review   ▤ Files              |
|        ◉ Browser                       |  tool rows
+---------------------------------------+
```

### 5.2.1 Light-theme surface

- Panel body uses quiet inset paper (`#fafafa`); the 46px header band and tool
  chrome (review toolbar, browser chrome, file viewer header) stay white
- The 46px header is a single-row clipped tab strip plus a tight `+` trigger.
  Tabs keep a stable `72px–180px` width and a visible gap, so labels do not
  shrink into each other; only the strip scrolls when there are more tabs than
  the panel can show, and its edges fade where the row continues out of view.
  The trigger is outside it and never scrolls away. A New launcher
  tab carries the concise **New** title and the same data-driven tool rows as
  the former entry point. Shortcut labels are rendered only for real bindings.
- Tab close uses a hover/focus/active `×` affordance: the active tab always
  shows it, every other tab shows it on hover or focus. Middle-click and the
  shared right-click / `Shift`+`F10` tab menu close as well. The active tab uses
  the normal active fill, while overflow is handled by the strip rather than by
  a second resource list. Launcher rows use the same fast hover/focus feedback
  as other panel rows.
- Active tabs, file-tree rows, and diff headers ease hover fills with
  `--motion-duration-fast` / `--motion-ease-out`. The resize handle matches the
  sidebar: a 32px centered 2px grip that appears on direct hover/focus, with
  the solid accent reserved for keyboard focus and an in-progress drag
- Browser URL and empty-tool chrome share the light inset field treatment used
  by Settings controls (D148)
- Every empty state in the panel — the no-resource body and each tab's own —
  uses the proportions the rest of the app already uses (`.ext-empty`,
  `.projects-empty`): a 38px round tiled icon, a title at
  `--text-base-plus` / `--font-weight-medium-plus`, and muted `--text-md` copy.
  Copy wraps at 34ch rather than 48ch because the panel can be 244px wide. No
  hero art, cards, or marketing framing (design-system §14, D206)

### 5.2.2 File manager plugin surface

The vendored `pi.file-manager` view browses, opens, and edits the project
entirely inside the plugin's isolated page:

- The tree loads one directory at a time, keeps directories above files,
  preserves expanded folders, and shows per-file-type icons and file sizes
  without walking the whole workspace up front. Search (`fs.glob`-equivalent
  filename matching) lists hits without expanding the tree, and refresh
  disables itself while it reloads the root and the expanded folders.
- A context menu on a row offers create, rename/move, **Open with default app**,
  and **Show in folder**. The last two are offered for files only: the host
  refuses them for directories.
- Selecting a file replaces the tree with a focused viewer: syntax-highlighted
  editing with save, a Markdown preview toggle, image and audio/video viewing,
  CSV/TSV tables with paging and sorting, a JSON tree, and read-only SQLite
  browsing with a SQL query box. Binaries report that they cannot be previewed
  rather than being decoded, and every viewer names its own bound — 2 MiB for
  text, 8 MiB for images, 24 MiB for media, none for databases, whose bytes stay
  out of the page.
- A toolbar action on a text file copies the whole buffer the editor currently
  holds — unsaved edits included, an empty file as an empty string — to the
  clipboard through the host's `clipboard.writeText` call, which asserts the
  manifest's declared `clipboard.write` permission and audits the write. Nothing
  is read back from the clipboard and no other clipboard call is made. The result
  is localized inline feedback; a file switch, or a result that arrives after one,
  cannot attach `Copied` or `Could not copy` to the wrong file.
- Saving is atomic and refuses to overwrite a file that changed on disk since it
  was opened until the user confirms. Loading, read failures, unsupported
  binaries, oversized files, empty folders, and folders that fail to load each
  have a distinct localized state, and a failed directory can be retried in
  place.
- When the host asks the view to show a file, the left file list is collapsed and
  persisted (ADR 0262). If that file cannot be opened — for example because the
  project changed between the request and the next poll — the empty state offers
  **Show file list** in the pane itself, beside the hint, so the way back is not
  only the small toolbar toggle that had just collapsed the list. The button
  appears only while the list is collapsed and no file is open. The request
  itself is planned against the live `workspace.get()` result, so a relative path
  is not resolved against a stale project group and the following poll does not
  discard the file it just opened.
- The two-second `workspace.get` poll and the unsaved-changes confirmation never
  answer for the user: a poll that delivers the project group already on screen
  is a no-op, and an open request keeps its pending confirmation when that poll
  arrives, so the confirmation is asked once and still opens the file it named.
  A genuinely newer project group still replaces the pending switch, and Cancel
  leaves the current project and its buffer untouched.
- The view chooses which folder of the open project it browses from a control in
  its own top-left area: the project's primary folder by default, its other
  folders after that in group order (ADR 0249), remembered per project and
  independently of what the app shows as the workspace. The switch is
  plugin-local — it changes neither the visible workspace, nor the agent's tool
  roots, nor a session's primary path, nor project instructions or memory
  (ADR 0263). Its own context-menu actions follow that choice: a file of a sibling
  folder is handed to the host as an absolute path, so opening it with the system
  default app or revealing it reaches the file in the folder being browsed
  (ADR 0264).
- The page follows `app.getAppearance` and `appearance:changed` for base theme
  and English/Simplified Chinese copy, and `workspace:changed` for the open
  project and its folder list. `workspace.get`, `app.getAppearance`,
  `fs.openDefault`, `fs.reveal`, and `clipboard.writeText` are the only host
  channels it calls; its own reads and writes go through its host process, which
  keeps the jail of the one folder the view is browsing — never the whole group —
  refuses credential paths, and records writes to its own audit log (ADR 0241,
  ADR 0263). `clipboard.writeText` is the write-only clipboard call under the
  manifest's `clipboard.write` permission: it is granted when the host loads the
  bundled manifest, is permission-asserted and audited by the host, and the view
  never reads the clipboard (no `clipboard.read`).

- During a Browser session switch, Main hides the previous page immediately.
  A retained destination page is shown without reloading; a new destination
  stays hidden until its current main-frame navigation commits. Root lookup or load
  completion from a superseded request cannot navigate, reveal, or publish the
  old session as current. A session without a remembered preview stays empty;
  closing the panel or disposing the guest wins over pending work. Normal
  navigation within the same session retains that session's visible content.
  The address bar immediately shows loading feedback. A current main-frame commit
  reveals the page without waiting for images or subframes; those continue to
  drive the loading/stop control. A failed switch or one exceeding the 15-second
  main-frame wait shows a retryable error, with the old guest hidden. Superseded
  and cancelled requests cannot publish over the new navigation. The address
  bar accepts `file:` URLs and absolute paths to existing local files anywhere
  on the machine; a local file page may also navigate to other existing local
  files. Missing files, directories, remote file authorities, and unsupported
  schemes are rejected before loading. Relative paths remain rooted in the
  session workspace. BrowserPreview remains workspace-scoped.

- Browser address input accepts HTTP(S) URLs and scheme-less web hosts. A
  `localhost` or dotted hostname followed by a numeric port (for example,
  `localhost:3000/index.html` or `example.com:8080`) is treated as an HTTP
  address rather than a custom URL scheme. Unsupported schemes remain blocked;
  explicit local-file navigation is not limited to the workspace. BrowserPreview
  continues to use the in-root file path gate.

- Opening an HTTP(S) link in the work panel creates an additional Browser
  resource tab instead of replacing the previous URL. Each tab owns a host-retained WebContents, address, title and navigation
  history. Switching hides/shows pages without reloading, preserving live form,
  scroll and JavaScript state. Hidden pages use background throttling. Closing
  tabs releases their page/CDP resources; no automatic suspension or restart DOM
  recovery is promised. Address-bar and
  ordinary in-page navigation stay in the current tab. Website new-window links
  follow Link open destination: another work-panel tab, or the system browser.

- BrowserPreview reuses the originating session's Browser tab already showing
  the same current page — activating it with its identity, label, and host
  page preserved, so no navigation or reload is forced — and creates a resource
  tab only when no tab shows that page. A page is the tab's current location:
  a different location (including a different query or hash, or a page the tab
  navigated to since) opens a separate tab, and manual browser opens keep
  creating independent tabs. A background navigation is retained for its
  session's selected tab (or consumed once by its first tab). A new blank tab
  reports empty state.

- Main-frame same-document navigation (fragment links and History API routes) updates
  the browser address, history controls, and loading state without requiring a
  full document load. Subframe events and events from an invalidated session or
  replaced main frame must not publish browser state.

### 5.3 States

| State | Behavior |
|---|---|
| Closed (default) | Not rendered; startup has no retained tabs. The viewport-fixed toggle or `Cmd/Ctrl + J` reveals the panel without creating a tab. Visibility is shell state (D661), so a closed panel stays closed when the conversation, project, or visible content changes; the next reveal shows the visible conversation's retained resources. Inline review cards remain available in the transcript because they are message-scoped and do not require the work panel. |
| Open | Docked flex row right of the main pane; opened by an artifact that targets the visible conversation, the viewport-fixed toggle, or `Cmd/Ctrl + J` at a committed preferred width of at least 244px (new-profile default 360px), capped by the live three-column budget. The toggle, `Cmd/Ctrl + J`, or the header collapse action again collapses it, retaining the visible conversation's resources. Switching, creating, or forking conversations and activating a project leave it open. |
| Preview (maximize) | MainChat is unmounted and the panel fills the client area beside the sidebar. The mode is transient and restores the prior panel width and sidebar state when left. |
| Multiple artifacts | The header keeps a horizontally scrollable tab strip. The fixed `+` action creates a new launcher tab; its buttons open Review and all in-scope plugin views without duplicating open resource tabs. |
| Session switch | The destination session's tabs, active tab, file request, and Browser resource replace the previous session's panel content atomically; neither context is deleted, and the panel's open or closed state is left untouched (D661). |
| Resizing | The inner left divider follows anchored pointer delta or keyboard input for the panel target; pointer changes are frame-coalesced and committed in the renderer. Escape, pointer cancellation, or lost capture restores the prior panel width. Native window edges resize only the fixed application window on every platform. |
| No workspace | Each tab renders its own "open a project" empty state |
| Open with no resource | `Cmd/Ctrl + J` reveals the panel without creating a tab, so the body renders the New launcher. Clicking `+` creates an explicit, closable New tab with the same launcher rows. Activating a row from that tab replaces it with or selects the singleton view. Closing the final tab leaves the panel open in the no-resource state. |
| Constrained work area | The panel is capped by the shared three-column budget inside the existing client area; MainChat never drops below its 450px floor and the expanded sidebar yields at the threshold |
| New launcher active | The body hosts concise Review and plugin-view buttons. Each row replaces the launcher tab with its destination or activates the existing singleton; the page is independently closeable. |
| Plugin view active | The body hosts the plugin's own isolated page as a native `WebContentsView`, positioned from the measured surface rect. It remains visible at its full rect while the divider is being resized or a New launcher tab is created; creating a page never pushes the plugin body down or changes its bounds. Embedded plugin documents start with zero root/body margin and border and a transparent background, so the host panel and plugin theme own the visible surface edge. It is hidden whenever the tab is inactive, the panel is animating, a panel-wide blocking overlay is open, or the dock's own tab menu is open — the menu portals to the body and lands over the panel body, so the page is released for the menu's lifetime and re-attached at the same rect when the menu closes. That is the same rule the Browser preview follows, since both composite above renderer content. A view whose plugin is disabled, uninstalled, reloaded, or crashed is destroyed; the tab stays and re-opens the page on the next lifecycle event (ADR 0104) |
| Plugin out of scope | A view contributed by a plugin that is not active in the current project disappears from the New launcher when the project changes. Unlike contributed themes, which are one global setting and stay unfiltered, a view is scoped work |

### 5.4 Interactions

- Native plugin bounds follow the placeholder's complete viewport-relative
  rectangle after every renderer layout commit, not only after the placeholder
  changes size. Sidebar collapse/expand, preview mode, and ancestor transforms
  therefore cannot leave the host `WebContentsView` at an earlier horizontal
  position or expose an uncovered strip beside Browser or another plugin view.

- Trigger: file/URL references and BrowserPreview create/activate their
  resource tab in the originating session's runtime context. BrowserPreview
  events carry `sessionId`, and the renderer retains that session's preview
  path/URL as its Browser resource. Review is never triggered by a tool
  result: it opens only from the `+` launcher row or from the retained panel
  context the viewport-fixed toggle and `Cmd/Ctrl + J` reveal, so a successful
  workspace Write/Edit cannot open, activate, or resize the panel in any
  session.
  The plan/goal approval artifact still creates or activates a tab in its
  originating session, but the host picks its surface: the bundled file view when
  that view is launchable, otherwise the host file tab (D452).
  The viewport-fixed toggle and `Cmd/Ctrl + J` both toggle the active session's
  retained panel context: they reveal the panel without creating a resource and
  collapse the visible panel without deleting one. With no active session the
  toggle is disabled and the shortcut does nothing. Both are ignored while
  Settings is the active page.
  Background artifacts may update that retained context but never reveal it,
  resize the window, or change visible selection/focus. The transcript does
  not create a global Review changes launcher: each successful workspace
  Write/Edit row owns only its adjacent InlineReviewCard, and another session
  cannot render that card in its transcript. Repeated resources deduplicate
  within the originating session.
- Review truth: host-core adds one bounded `details.review` record to each
  successful workspace Write/Edit result. The renderer reads that record from
  the owning transcript message, so a tool row's own status, counts, and hunks
  describe exactly what that row changed and remain available after a commit,
  restart, or workspace switch. That per-tool record is display evidence, not the
  panel's list and not the source of a baseline. The Review tab shows one row per
  file a conversation changed, and the host derives both the set and the baseline
  by scanning the session's own snapshot records — never from the renderer's
  message window, so a file whose first edit scrolled out of the transcript is
  still listed, and a record whose display payload was trimmed still contributes.
  Each row compares the bytes recorded before the conversation first modified that
  file with the working tree as it is now; repeated edits collapse into the row,
  and a file that ends up byte identical to its recorded baseline is not a changed
  file at all. A row is identified by its workspace root and relative path, so two
  project folders that hold the same relative name are separate rows; a root is
  shown only when the session spans more than one, and the full path stays in the
  row's tooltip and accessible name. The summary bar states the changed-file count
  and the summed net `+`/`−`. A file whose change could not be counted contributes
  no number: the totals then read as a lower bound, and its row states the specific
  reason (file too large, change too large to compare, earlier bytes not retained,
  folder no longer available, or the request's comparison budget already spent)
  instead of a zero, and the row's header renders no counts element at all.
  A record the host could not read at all also makes the totals a
  lower bound and disables rollback, because the missing record could be an earlier
  edit of the same file. Each row is collapsed by default and expands to the hunks
  and one rollback action. Rollback restores that file's first recorded bytes: the
  host compares the current content with the latest recorded post-tool hash for the
  file and returns a conflict without overwriting later or external work. Per-tool
  records keep their own rollback in the transcript. Opening the panel, switching
  sessions, or returning to a session re-reads the host's answer; while an answer is
  in flight the previous session's rows are not shown and cannot be rolled back.
- Review comparison bounds: a comparison trims the common leading and trailing
  lines before it solves anything, so a one-line edit in a very long file still
  produces a real hunk with exact `+`/`−` counts. The changed region is solved
  exactly up to a bounded budget and otherwise bisected on a line that occurs
  once on both sides; when even that budget is exhausted the row reports that
  the change is too large to compare and carries no counts. One answer shares a
  total comparison-work budget and a total hunk-text budget across its rows, and
  a body that would exceed the record ceiling is dropped while its exact counts
  remain, so a review record always survives the transcript's display cap with
  its identity fields intact. Snapshot bytes above the per-side byte ceiling,
  unretained earlier bytes, invalid UTF-8 or unsupported encodings, and paths
  that leave the workspace each report their own reason and never claim zero
  additions or deletions.
- Review diff display is separate from comparison and wire data. Valid UTF-8
  containing NUL renders as text; the shared transcript, tool-detail, and remote
  hunk renderer escapes invisible C0 controls (except TAB/LF), DEL, and C1 as
  visible `\uXXXX` segments with code-point title/ARIA metadata. Tabs, newlines,
  and ordinary Unicode remain literal, raw hunk text is unchanged, and each
  rendered card or remote hunk group applies the existing 64 KiB content ceiling
  after escaping and stops emitting later rows or text once that ceiling is
  exhausted. Escapes generated by the renderer are wrapped in a subtle
  theme-token chip with code-point title/ARIA metadata, so a literal
  backslash-`u` sequence in source text stays visually unmarked and
  distinguishable. Exhausting only this display ceiling shows the existing
  diff-too-large note without changing known counts.
- Header tabs: the strip is a `tablist` containing one `tab` for every open
  Review, file, or plugin view. Clicking a tab activates it; the active tab is
  scrolled into view. Its close button, middle-click, and the shared tab menu
  (close, close others, close to the right, close all) close it, selecting the
  right neighbor and then the left. ArrowLeft/ArrowRight/Home/End move between
  tabs and Delete/Backspace closes the focused tab. Pressing and moving a tab
  by 8px starts reordering; dropping on either half of another tab inserts the
  source before or after it. Holding the pointer near either edge auto-scrolls
  the strip toward off-screen tabs. `Alt+ArrowLeft`/`Alt+ArrowRight` reorders
  the focused tab without changing its active state. The `+` trigger remains
  fixed beside the strip in the header's right action lane, which also holds
  maximize and the panel toggle, and creates a new launcher tab.
- New launcher: each `+` click creates a unique, active New tab. Its body uses
  the Review-plus-plugin tool list as buttons. Selecting a row replaces the
  launcher tab with that destination or activates its existing singleton.
  `Cmd/Ctrl + J` itself still creates nothing — it reveals the panel's current
  context, while `+` is the explicit new-page action.
  The "open a project" empty states carry no action button: opening a project
  resets the panel context and hides the panel, so the button would undo the
  surface that offered it (D224).
- Resource header: the 46px header shows the scrollable active tab and fixed
  `+` button. A subagent detail uses a back arrow in the header. Arrow keys,
  Home, End, and Escape operate the tablist; creating a launcher page never
  changes a native plugin surface's bounds.
- Tab close: closing an active tab selects its right neighbor, then its left;
  closing the last tab leaves the panel open on the New launcher. Closing a
  subagent tab closes a view only and never stops the child; a browser tab keeps
  its existing page cleanup. The panel-level collapse control is the
  viewport-fixed shell toggle (not in the work-panel content header) and hides
  the panel without deleting the runtime tab set; a later artifact reopens it.
- Context change: selecting another session atomically projects that session's
  retained `{open, tabs, activeTabId, browserResource}` state. The previous
  session's context remains in renderer memory and is restored when selected
  again. A workspace selection with no active conversation hides the panel.
  Every context remains bound to its originating session/workspace, so relative
  file and Browser resources are never reinterpreted against another workspace.
- Resize: the inner left-edge handle changes the panel's committed width in the
  renderer. Moving it left grows the panel into MainChat's internal space until
  the shared budget is exhausted; when the 450px floor is reached the expanded
  sidebar collapses immediately, and moving it right gives that space back to
  MainChat. `ArrowLeft` / `ArrowRight`
  adjust the panel width in 16px steps (`Shift` uses 32px), and `Home` / `End`
  reach the current dynamic minimum and maximum. Pointer math is anchored to the press position
  and starting panel width, so grabbing the handle cannot jump the divider;
  moves are frame-coalesced. Escape, pointer cancellation, and lost capture
  restore the press-time panel width. The 10px hit area keeps a column-resize
  cursor and suppresses text selection during the gesture. A double-click on
  the divider restores the default 360px width, clamped by the same live
  minimum and three-column budget, so a reset never breaches the MainChat
  floor.
- Browser capture and resize: screenshots and raw `Page.captureScreenshot`
  calls serialize per retained browser page. While a capture is in flight,
  the page retains the latest requested bounds without changing its native
  viewport. Capture completion or failure applies those bounds if the page
  is visible; a hidden page receives them when shown again. Queued captures
  stay on their original page and fail if that guest was closed. Other pages
  remain independent, and resizing never triggers an extra screenshot.
- Persistence: the panel keeps one versioned renderer preference per profile,
  `{version: 2, width, open, sessions}` in localStorage `pi.desktop.workPanel`.
  It stores the committed preferred width, whether the panel was open, and —
  per conversation — the ordered tabs that can be rebuilt plus the active tab
  id. Writes stay bounded to 60 conversations with 40 tabs each, and the
  conversation on screen is written first, so the bound never drops it while the
  remaining slots fill from other conversations. Runtime handles stay out of it:
  a file tab's request, file contents, a Browser tab's live page and DOM, and any
  delegation or plugin execution are never stored. A legacy `{width}` record, an
  unknown version, unreadable JSON, or unavailable storage degrades to the stored
  width (or the default) with the panel closed and no tabs.
- Restore: the preference is read at startup and projected once the store has
  selected its conversation. A context survives only for a session the host
  still lists, so a deleted session, a remote-prefixed session, and an empty
  context are dropped instead of shown; unknown tab kinds and unusable
  resources are discarded, and an active id whose tab did not survive selects
  the first surviving tab. The panel reopens only while such a session is
  visible, so an empty home never shows a standalone dock. The active file tab
  receives a fresh request, which is what makes the file view read the file
  again; a Browser tab keeps the page it last reported and its native view
  loads that page when the tab is shown; Review, plugin, subagent, and empty
  New launcher tabs reopen as the tabs they were. No turn, tool call,
  delegation, plugin view, or agent execution resumes, and the transcript is
  whatever durable storage already held.
- Opening and collapsing never request a positive native reservation and never change
  native window bounds. The panel flexes inside the existing client area, so
  MainChat reflows beside it while retaining its 450px hard minimum; the
  expanded sidebar is the column that yields, and closing the panel restores a
  sidebar the layout collapsed. Background session artifacts never update the
  visible panel or window geometry.

### 5.5 Accessibility

- `<aside>` landmark. The header exposes a `role="tablist"` with one
  `role="tab"` per open New launcher or resource, `aria-selected`,
  `aria-controls`, roving `tabIndex`, and localized close buttons.
  ArrowLeft/ArrowRight/Home/End move through tabs and reveal each tab as it is
  reached; Delete/Backspace and middle-click close the focused tab, and
  `Shift`+`F10` or the context-menu key opens the same tab menu a right-click
  opens. The `+` button is a direct action with a localized label and no popup
  state. A New tab's body is a labelled `role="tabpanel"` containing a labelled
  `role="group"` of ordinary buttons; the legacy no-tab reveal remains a plain
  labelled group. Each resource body remains a `role="tabpanel"`.
- Resize handle: focusable `role="separator"` with
  `aria-orientation="vertical"`, a localized label, dynamic
  `aria-valuemin` / `aria-valuemax` / `aria-valuenow`, visible focus, and
  Arrow/Home/End keyboard control. Escape cancels an active pointer gesture.
- Every resource close and the viewport-fixed panel toggle expose localized
  names. The toggle uses `aria-pressed` for open versus closed.

### 5.6 MVP constraints

- Tab content specs: Review has host-guarded rollback but no line comments;
  Browser is user-driven (no agent control); Files is read-only
- Single panel instance; no per-tab detach or split

### 5.7 Subagent task conversation

A delegation card opens the selected delegate in the same right-side dock as the
work panel. The dock is an inset side sheet holding the child's own conversation:
the task brief it was given, and the delegate's live process.
It does not render separate Details or Output tabs.

A child that is actually running ends its rows with the transcript's own working
indicator. The indicator is suppressed while the child waits on the user — a
permission card or an asktool question opened for one of its calls — so the wait,
not a working claim, is what the reader sees.

- The selection is renderer-local and session-scoped: it stores the `sessionId`,
  the chain identity, and the delegation id it was opened for. The panel reads
  that chain through its own `session.get` delegation scope (ADR 0335) instead
  of re-finding rows in the live/retained main transcript, so it keeps showing
  what it loaded while the main reading window is reduced, replaced, paged, or
  restored. Rows it already displayed stay displayed until the user closes or
  switches the tab: the chain's own cached entry holds them, live child rows
  are routed into that entry as they are published, and a durable read replaces
  only the durable range it actually read. A row that arrived live and that no
  durable page has named yet — a tool that started but has not ended — survives
  that read as well, including the newest-window replacement a gap wider than one
  synchronization forces; it retires once, when a page names the same id and the
  durable value replaces the live copy. One version per call is held — the state
  its latest live event stated — so repeated publications of a streaming tool
  cannot multiply it, and a replay of an earlier unsettled frame never downgrades
  a row that already reached its end, on any read path. Live content and read lifecycle have
  separate owners: a live publication never marks an in-flight read finished,
  and a read whose answer was captured before a live row arrived leaves the
  entry stale, so a reopen reads the newest page again — extending the window
  when that page is adjacent and replacing it when it is not — and never merges
  a distant tail into the held range; a failed read keeps those rows on
  screen with the failure stated inline and a retry. The rows are bounded
  (§9.9): a trim or eviction can drop old rows, and only a main-window change
  is guaranteed not to. The header and process follow that own source, so a
  running child's thinking, tool calls, and answer fragments arrive and stream
  there, not through the main pane. Live row growth while an older read is
  still pending does not commit that page: the older-loading label stays
  visible and the reading hold waits for the requested read to finish.
- The history window and the live activity are two projections of the same
  state, not two copies of it. The window draws the durable range the reader
  opened; a separate live-activity section below the rows answers what the
  chain is doing right now, projected from the parent's live array by the
  chain's own selector. It lists in-flight work only — child tool rows still
  `preparing`/`running` and assistant rows still `streaming` — and never
  `Task` dispatches, which are briefs the history owns. Rows the window
  already draws are excluded, so a following tail that merged a live row
  inline never shows it twice, and the section mounts nothing while it is
  empty. The projection needs no entry: a delegation opened late — its `Task`
  still running, its first read still in flight — already shows the running
  tool there, even when the first durable page lands on an older range of a
  longer history. It needs no eager entries either: only an open tab projects
  its own chain. A `tool_end` settles the row out of the section exactly once;
  when the durable page has not caught up yet the row is briefly absent from
  both views, which is the honest state rather than a second pending list.
  Explicit older/focus/latest navigation semantics are unchanged.
- A chain is read across all of its executed `Task(resume)` runs, so a delegation opened
  by a resumed run is the same child conversation as its original dispatch, and
  an older caller's `Task` tool-call id resolves to it too. A rejected resume —
  `error`/`denied` with no delegation handle and no child rows — started no run,
  so it joins no chain, seeds none, and renders no turn: the tab stays on the
  running delegation and the failed request keeps only its parent tool row.
  answers with the chain's canonical identity — the earliest root dispatch's
  `delegationId` — and returns every `Task` / `Task(resume)` message of that
  chain as history context, so the brief row is readable even when those calls
  sit far above any physical page. That context is display-only and is always
  present for a resolved chain; an id that resolves to no chain returns no
  session instead of a page with empty context. Three states stay distinct: loading while the
  scoped read is in flight, unavailable for an id that resolves to no chain at
  all (the host returns no session, with a retry) or a read failure, and empty
  for a chain that exists but has produced no child row yet. A live `Task`
  dispatch whose durable row is still queued in the persistence outbox is none
  of those: the tab is ready with the live rows it already holds, states
  nothing missing, and takes one first durable page once that dispatch is
  observed settled, when the session is read again after another, or when the
  tab is reopened. A main window that has moved past the dispatch keeps that
  ready state rather than guessing from rows; the first read its next
  reactivation or reopen makes resolves it. Unavailable is reserved for an id
  with neither a durable chain nor a live `Task` row, and for a dispatch
  observed settled whose transcript still lacks the chain.
- A search hit inside a child's rows is a nested target. Search stays a
  physical read: it locates the row and returns `navigationParent`, the direct
  parent `Task` call, and the reader's existing main range is restored exactly
  as it was — the jump never retargets or rewrites the main view. Showing the
  child means opening the dock on that chain: an open request for any identity
  of a chain that already has a tab lands in that tab, which keeps its own key
  and mounted surface, so the focused row follows the tab the request landed in
  (the chain's root `delegationId`, not the call id that asked). The main pane
  never pretends the child row is part of its own page, and reading the child
  never widens the main page.
- The task description is each accepted Task call's `task` argument, rendered
  once as that turn's selectable user row. Root and resume briefs keep their
  source message identity (`data-message-id`) and stable call identity across
  history-page merges; each appears once at its own chain position, followed by
  that call's children in transcript order. Ordinary top-level main rows are not
  part of a local delegation-scoped transcript. The delegate's thinking, tool
  rows, and answer fragments reuse the same components and styling as the main
  conversation. A thinking-only row carries the source message identity so it
  can anchor a prepend even when no answer or tool fragment is visible. Card
  titles, the task brief, and step summaries use the available width and wrap or
  clamp to multiple lines; long paths, commands, and tool summaries in the live
  process wrap inside the dock instead of becoming one-line ellipses.
- The task prompt is a turn opening, not a context header or a page header.
  Its visibility is decided by one fact: whether that turn has a child row in
  any projection the tab draws — a retained history page, live activity, or a
  hydration-mounted unit. A visible child brings its prompt with it, exactly
  once, in run order; a turn with no visible child (a known empty chain, a live
  Task row with no child, or children that settled without entering the window)
  draws no orphan prompt. A window cut inside a run therefore draws the prompt
  above the children it holds, and older pages add children under that same
  opening. Every chain `Task` row stays available out of band as context for
  chain identity, tab naming, and metrics, but ownership alone never makes a
  prompt visible. Live activity rows join the same turn list as the durable
  window, never a second transcript: a streaming child makes its turn's prompt
  visible outside the history window, and a child that settles without entering
  the window takes that visibility away with it. A later `Task(resume)` run
  opens with its own children at its own chain position while earlier runs keep
  theirs. Host rank cursors and `historyRuns` (`taskRank` / `firstChildRank`)
  remain paging and sort metadata (§ `historyRuns` in
  `03-runtime/06-host-rpc-protocol.md`); they are never downscaled into a UI
  visibility gate, so a rank outside the window says nothing about whether a
  live child of that turn is on screen.
- When a scoped answer echoes `order: "announce"` (ADR 0348, ADR 0352), that
  rule uses the structured tuple space: rows sort by
  `canonicalPosition` `(contextAnchor ?? announceOrder,
  contextAnchor ? announceOrder : 0)` — a generation's rows anchor at the
  input it consumed (a child generation at its parent `Task` row's stamp),
  so pre-delivery output stays above a steering row that was announced
  mid-generation while post-delivery output falls below it. Live rows
  derive the same tuple from their own `contextAnchor`/`announceOrder`;
  a coordinateless row is a barrier that keeps host array order. There is
  no per-party ordering rule, and the host's durable tuple outranks an
  inverted live tail. `firstChildRank` and
  `taskRank` order and page rows only; they do not decide whether a prompt is
  drawn. Rank and physical cursors are never joined: a change
  of `order` replaces the retained window. A rejected `Task(resume)` still
  joins no chain and draws no prompt; an answer without the echo keeps the
  physical rule above exactly.
- The dock has one scroll owner, the panel body. The scroll owner is
  keyboard-focusable and exposed as a polite `role="log"` so streamed rows
  remain discoverable without forcing focus changes. The live process is
  rendered in normal content flow without a nested `.subagent-run-rows`
  scrollbar, so a long process cannot create a second scrollbar or leave a long
  empty tail. The detail column and its process wrapper must opt out of flex
  min-content sizing, so long commands, paths, and tool summaries stay inside
  the committed panel width instead of expanding the side sheet beyond the
  client area.
  While pinned to the latest output, the panel body follows new process rows;
  a real upward gesture pauses follow and exposes the standard jump-to-latest
  control. Older-loading furniture stays mounted at a fixed height, hides its
  label when idle, and is excluded from native scroll anchoring so showing or
  removing the indicator cannot shift the transcript.
- The tab is the child's own conversation. Its strip label names the work the
  delegate was given — the delegation chain's original task description, the
  role when an older log carries none, then the localized unnamed label — and the
  tab body opens with that same brief as a turn's first user row whenever that
  turn has a visible child, followed by the
  delegate's thinking, tool rows, and answer fragments, which reuse the same
  components and styling as the main conversation. The tab header carries the
  outcome and one localized metrics group (occupancy, spend,
  turns/calls, and average speed); no ownership label exists, and
  the header states the child's own state, never the main turn's; the child's model and reasoning
  level are stated once, in the tab
  composer's static model chip. Every figure in that group is stated only as the
  chain reported it: an unreported counter leaves the turns/calls figure out
  rather than printing `0`, an occupancy no segment of the chain has reported
  keeps its `—` (a segment that reports none leaves the last known figure
  standing), and an unreported spend keeps its own labelled `—`, while a
  reported zero is stated as zero. The context and spend slots never appear or
  disappear as a live run starts reporting — a just-started delegate with no
  window and no spend yet reads `Context —` beside `Spent —` — and no dash in
  the group is explained by a helper icon.
  Long paths, commands, and tool summaries in the live process wrap inside the
  dock instead of becoming one-line ellipses.
- The metrics group ends with average speed, labelled `Speed` and stated in
  the exact unit `tok/s`: one session average for the selected chain, computed
  from its canonical per-run totals (`basis: "request"`: the provider's full
  reported output count — reasoning included as reported — summed over the
  summed complete dispatch-to-response-completion durations of the valid
  successful requests) and stated with no estimate prefix and no tooltip.
  Only valid historical stored `request` totals — unversioned, with integer
  token/sample counts and a finite positive duration — join the figure.
  Versioned, malformed, or fractional-count totals and stored totals on the
  retired client-estimate (every revision), stream, or unmarked bases are
  treated as absent, never mixed into this figure, and never recalculated.
  Failed, aborted, and in-flight runs never contribute, and child transcript
  rows never contribute no matter what usage or stream figures they carry. A
  re-reported run segment replaces its totals rather than adding a duplicate;
  only distinct run segments sum. A real provider zero over a positive
  request span is a genuine `0`; a chain whose snapshots carry no totals
  reads `—`, never an invented zero or a heuristic estimate.
- A delegate that settles without completing explains why, because the process
  alone does not: a `Failed`, `Timed out`, or `Aborted` capsule with no reason
  is all a reader gets, and a delegate that dies before emitting a message row
  has no other carrier for its failure. When the delegation roster entry
  reports `error: { code, message }` (ADR 0089), the panel closes with an error
  card in the transcript's error visual language — the localized
  `errors.<code>` sentence when that code is registered and the localized
  `chat.subagentStatus.*` outcome otherwise, the stable code, and the raw
  message behind a Show details / Hide details disclosure with a copy action.
  The disclosure control sits in the card's heading so it stays reachable while
  the details are collapsed, and the card follows a **non-success** terminal
  outcome, so a completed or still-running delegate never shows one.
- The view is the work panel's `subagent` tab, one per delegation chain, in the
  same tab strip that hosts Review, files, and plugin views. A card of a chain
  that already has a tab focuses that tab in place: the original dispatch's id,
  a parent-issued `Task(resume …)` call's id, and the call id a card carries
  before its handle lands are one child, so one child is never two tabs and the
  strip never re-points the tab at the identity just opened. The tab therefore
  keeps the surface it already mounted, and with it its scroll position and
  history window; only a title captured after the tab opened is filled in, and
  a later prompt of the same chain never renames the work its chain already
  named. Closing it returns to the previously active tab, if any;
  `Cmd/Ctrl + J` hides the whole panel. Opening another child's card activates
  its own tab without changing panel width or the conversation scroll position.
- A tab represents its whole resume chain, never a single run of it. The tab
  resolves the chain's newest run for its transcript and header outcome, and
  the header follows the child's own `Task` snapshot, so a continuation opened
  elsewhere — a new card, another tab, or the parent model's own `Task(resume)`
  — never strands the tab the user already had and needs no second tab. No tab
  is treated as stale and there is no "continued elsewhere" state.
- The tab combines the message list with the shared Composer footer (the
  historical Composer restored for this surface): image pick/paste/preview,
  IME composition, autosize, and send/stop behave exactly as in the main
  Composer. Sending to a running child steers it; sending to a settled child
  continues its chain — alongside, not instead of, the parent model's own
  `Task`, `TaskSteer`, `Task(resume)`, and `TaskStop` calls. The input is
  local-only and fails closed (no input at all for remote or native-Pi
  sessions). A tab opened while its `Task` call is still being created
  follows that same call once the run's identity lands instead of going blank.
- Above the Composer the footer carries the compact model/reasoning strip:
  a static bot icon, the model id, `·`, and the reasoning level are plain
  display with a localized `Model` / `Reasoning level` accessible label; the
  binding never becomes a picker here. While the chain's latest run is
  running, the Composer's stop slot carries that one child's stop handle;
  settled runs render no stop control. The transcript fills the space the
  Composer does not take.
- A prompt is stated once: a `Task` call renders its `task` argument as one
  user row, and the seeded child row that repeats the same text for a
  continuation is that message, so it never renders a second time. `TaskSteer`
  echoes in the same run are separate user rows.
- The tab still renders the whole conversation: rows a `TaskSteer` echo or a
  retired direct continuation wrote render as user turns, their attachment
  images render inline from the transcript refs, and copying a message that
  carries none still yields plain text. The footer takes the work panel's own
  theme tokens, so a dark panel keeps its compact strip treatment.
- A session switch or leaving the chat route hides the selection. A stale or
  deleted delegation shows a localized unavailable state and never displays
  another session's rows.

## 6. SessionList

### 6.1 Purpose

List user sessions inside the sidebar: global pinned shortcuts, followed by
unpinned history for retained project tabs and path-less sessions.
Pin/archive/collapse state is a presentation over durable host
sessions, not a replacement persistence model.

A scheduled-task run's transcript is never part of this list: the run owns its
session (`task_runs.session_id`), the host reports that ownership as
`scheduledRun` on every session summary, and the Scheduled route is its entry
point. Global session search hides the same rows. Deleting the task releases the
transcript back into the ordinary lists (issue #1291).

### 6.2 Anatomy

Groups and session items:

```text
PINNED
           Pinned session title             project-name
[folder] current-project                         [+]
           Session title
[star] pinned-project                             [+]
           Session title
[folder] another-project                         [+]
           Session title
SESSIONS                                      [msg+][↕]
           Session title
```

Rows inside a project group are dated. The today bucket draws no header;
yesterday, the previous 7 days, the previous 14 days, and everything older each
draw a muted uppercase label above their rows, and only a bucket that holds rows
draws one:

```text
[folder] current-project                         [+]
           YESTERDAY
           Session title
           Session title
```

That label is an ordinary row of the list rhythm — no disclosure, no state, no
`aria-expanded` — unlike a project header, which is a real collapsible group.

Spacing ladder in the sidebar lists (`space-0.25` / `space-0.5` / `space-2` per
`04-ux/07-ui-design-system.md` §6.1):

| Relation | Gap |
|---|---|
| Row to row, including a date label and the load-more row | 1px |
| Project group header to its first row | 2px |
| Last row of an expanded group to the next group | 8px |
| Collapsed group to the next group | 1px |
| Section label to its first row | 2px |
| Sidebar section to sidebar section | 8px |

The 8px tail belongs to the expanded group itself, so the spacing is decided by
the preceding group alone: an expanded group is followed by 8px whether the next
group is expanded or collapsed, and a collapsed group is followed by 1px either
way.

The fold is one motion, not two. A collapsed group is a single grid row that
animates `1fr` → `0fr` over the 200ms normal duration, so every frame is a real
fraction of the group's measured height instead of a `max-height` clamp that
spends most of its curve above the content and then snaps. The rows are clipped
by an inner box with `min-height: 0`, never faded — opacity stays 1 for the whole
fold — and the 2px / 7px inset lives on the list inside that clip, so it travels
with the rows instead of holding the closed row open. Under
`prefers-reduced-motion: reduce` the fold keeps both endpoints and runs in a
near-zero duration. A folded group keeps its rows mounted, `aria-hidden`, and
`inert`, so they leave the tab order as well as the accessibility tree.

### 6.3 States

| State | Appearance |
|---|---|
| Active | neutral-accent outlined ring, active bg highlight, text-primary |
| Inactive | bg-secondary, text-secondary |
| Hover (inactive) | bg-tertiary |
| In progress | warning-orange breathing dot; no motion under reduced-motion |
| Completed | success-green check mark |
| Failed | error-red circled alert mark |
| Pinned project | filled accent Star replaces the Folder glyph; ordered before unpinned projects within the selected sort |
| Pinned conversation | shown once in the global Pinned section, with project context and the selected session sort |
| Archived | omitted by default; shown only when archived view is enabled |

### 6.4 Interactions

- Click: activate session
- Project matching uses the normalized full project path, never only the folder
  basename.
- Unpinned sessions for retained paths appear beneath their corresponding
  project group. Global pins remain available when their project is collapsed
  or closed; all sessions for closed paths remain discoverable from Settings →
  Project archive.
- Selecting a temporary session clears the active workspace so session and
  tool context do not imply project access.
- Rename opens a modal title editor from the session overflow menu or a
  project-archive task row. The editor trims the value, limits it to 80
  Unicode code points, focuses the field on open, traps focus, and supports
  Escape to cancel. Saving updates the task label across the sidebar,
  topbar, project archive, and search without changing transcript or recent
  activity metadata.
- Pin/archive actions update renderer presentation metadata; delete remains
  the explicit durable host operation.
- Create branch snapshots the idle conversation's complete current transcript
  into an independent session. The child stays in the same project or
  standalone Sessions section and becomes active; later transcript/configuration changes
  do not affect the source. The action is disabled for a running source.
- Copy conversation ID writes the durable session id to the clipboard. Open
  session path opens `<data_dir>/scratch/<sessionId>/` in the system file
  manager, creating the directory if it does not exist yet. Both actions
  appear only while developer mode is on.
- Copy conversation link writes the `pi-desktop://session/<id>` reference to
  the clipboard without developer mode. Pasting it into another conversation's
  Composer draft sends a bounded excerpt of that conversation with the turn,
  and the user message then shows it as a chip (§20B).
- Selecting a conversation with a different project first activates that
  project's workspace. A running turn in the previously selected session is
  not aborted.
- Sidebar body-level menus opened from toolbar or row triggers remain
  content-sized and use the same fixed rule as right-click menus: open 4px to
  the anchor's right without flipping to the left. Their surface width is
  capped for narrow viewports. This includes the Sessions sort menu,
  session/project overflow menus, and section create menus.
- Keyboard: arrow up/down, Enter to select
- Rename: row menu or project-archive task action
- Delete: row menu

### 6.5 Accessibility

- Each group is a labeled `section`.
- Scope-specific create buttons expose localized `aria-label` values.
- Active rows expose the selected visual state and retain their full title in
  a tooltip.
- Archived state and every task status are announced rather than conveyed by
  color alone. The status slot also uses different geometry for selected, in
  progress, completed, and failed.

### 6.6 MVP constraints

- Search remains a local title filter; archive visibility and ordering are
  local view controls rather than host queries.
- Temporary means **not bound to a project**, not ephemeral storage; these
  sessions survive restart.
- The standalone Sessions body is a 146px window over five compact 28px rows,
  their 1px row gaps, and the 2px label inset; it
  scrolls internally when more rows exist. The Projects list uses the remaining
  sidebar height and scrolls independently; neither region scrolls the footer
  or primary navigation. Both list scrollbars use the same global 6px,
  trackless, transparent-at-rest rule as the conversation and work-panel
  scrollbars; the semantic-ink thumb appears when its list is hovered, focused,
  or scrolling and remains visible while dragging, so the independent regions
  stay available without becoming persistent visual rails.

---

## 7. ChatTranscript

### 7.1 Purpose

Scrollable container rendering the ordered sequence of user messages, assistant
turns, lightweight tool activity rows, and permission cards for a session.
Provider-level assistant fragments separated by tool calls remain distinct in
storage but compose into one assistant turn until the next user message.

### 7.2 Anatomy

```text
+----+-------------------------------------+
|map | [User MessageBubble]                |
|rail| [Thinking disclosure]               |
|    | [Assistant Turn]                    |
|    |   [Assistant fragment]              |
|    |   [ToolCallRow]                     |
|    |   [PermissionCard] (interrupt)      |
|    |   [Assistant fragment (resume)]     |
|    |   [Meta + one action toolbar]       |
|    | [User MessageBubble]                |
|    | ...                                 |
+----+-------------------------------------+
```

### 7.3 States

| State | Behavior |
|---|---|
| Session activation | First activation re-pins and positions at the last record during layout, before the pane's first painted frame; a revisited pane restores its own retained scroll position instead |
| Session transition | A warm destination pane is revealed immediately with its retained content and position. If it is running or still holds a not-yet-flushed completed reply, its live renderer snapshot survives the durable revalidation read. A cold destination leaves the visible pane on its own session under a thin progress track until it commits; nothing is dimmed, hidden panes stay mounted and inert, and current stream updates are not deferred |
| Streaming | New tokens append; auto-scroll only while pinned to bottom |
| Turn start | Send / retry / regenerate re-pins follow mode and jumps to bottom |
| Thinking-only streaming | Transcript opens; the latest thinking disclosure opens unless the user has taken it over; no empty answer bubble; the tail status continues to identify the running turn |
| Running fallback | Compact animated-dot Working row throughout the running turn when no specific runtime phase or planning state is known, including pauses after partial output or completed tools |
| Running planning *(historical — Plan/Goal removed by D670 / ADR 0343)* | Compact animated-dot Planning / Goal row in that same slot throughout the planning turn; a runtime phase takes precedence, and pending user interaction or turn completion hides it. The Composer mode chip pulses |
| Idle | Scrollable; no auto-scroll |
| Permission pending | PermissionCard inserted inline; transcript continues after resolution |
| Context checkpoint | Existing transcript remains visible; compaction adds one divider row after the message it covers and one warning toast |
| Error | Error MessageBubble with actionable retry link |

### 7.4 Interactions

- Scroll: the first upward scroll movement immediately pauses auto-scroll,
  cancels pending follow work, and shows the "scroll to bottom" floating button;
  stream or resize updates cannot pull the viewport back down; send / retry /
  regenerate re-pins and jumps to bottom
- Jump to latest: the floating button offers the navigation that is actually
  left, not the follow flag. It is hidden once the viewport sits at the bottom of
  the newest range, including when the offset arrived there without a downward
  gesture (content shrinking below the reader, a grown viewport, a restored
  bookmark or a landed follow scroll), and it returns as soon as the reader is
  above that bottom again. A bounded range with later pages loaded, and a
  historical reading window (search target or restored bookmark), keep it: their
  bottom is not the live tail. Pressing it re-pins follow and remembers the
  arrival, so a hidden pane, a reveal or a session switch cannot restore the
  released position and resurrect the button. Follow mode itself is unchanged:
  only a real upward gesture releases it, and geometry alone never re-pins it.
- Hover message: its action row appears — Copy and the row's other per-turn
  actions.
- Assistant fragments emitted before and after tool calls compose into one
  `role="article"` turn. The turn exposes one trailing meta row and one action
  toolbar; Copy joins all contentful fragments in order, while Fork and
  Regenerate use the last contentful assistant message as the durable boundary.
  The toolbar mounts only when those actions are available: active turns and
  turns with assistant errors reserve no empty toolbar box. Running feedback
  stays adjacent to the last output instead of sitting below invisible buttons.
  Preserve the normal 14px assistant bottom padding and the runtime lane's
  full reserve (24px from a plain-text fragment to its status label at the
  default scale). User messages retain their real hover-action row and normal
  spacing, including before the first assistant output. Opacity hides those
  buttons without removing their space, so hover does not shift content.
 - Completed-turn visibility (renderer-only): whether a completed
   assistant fragment is displayed is decided by its real visible
   content — non-empty text, visible process/tool activity, a
   not-yet-dismissed error, or generated images — never by metadata
   alone. A fragment whose text is empty and which carries only a
   model id, usage, or a (now dismissed) error draws no row: once its
   error card is closed it leaves no isolated model label, meta row,
   action toolbar, or blank spacing behind, in the main transcript
   and in a subagent's transcript alike (§5.7 reuses these
   components). Hiding such a fragment changes display only: the
   turn's grouping, ordered parts, durable anchors
   (`lastTurnMessageId` for Fork/Regenerate/Rebuild), stored history,
   usage sources for the context inspector, tool rows, and collapse
   choices are unchanged, and a mixed turn keeps its remaining
   fragments in place. Streaming, waiting, activity, tool, error,
   visible-process, collapsed-summary, and generated-image states
   still render as before; this rule applies only to completed
   fragments with nothing visible left. Independent separator nodes
   (compaction, rebuild, and handoff rows, §8.4a/§8.4b) are never
   hidden by this rule, and labels are never deduplicated across a
   separator: content on each side may show its own label.
- Toggle Thinking disclosure: expand/collapse reasoning independently from the
  final answer. The latest reasoning row opens while it streams and closes when
  the turn settles only if the user has not interacted with it. The expanded
  content's left rule is itself a pointer and keyboard-focusable collapse
  control.
- Hover code block: copy button appears
- Click a transcript file reference with `:line[:column]`: resolve the file
  first, then open it in the host `file:` tab and scroll the requested line into
  view. Plain project-file references still prefer the bundled file view, whose
  open contract does not carry a line position.
- Hover or focus a minimap marker: show the localized sender and a bounded
  plaintext preview; multiple assistant fragments produced within one user
  turn are combined into one AI-response marker and preview; nearby markers
  magnify horizontally without reflowing the rail
- Click a minimap marker: smoothly scroll its message near the top of the
  transcript viewport
- Scroll the transcript: update the active minimap marker against an anchor
  near the upper third of the viewport
- Show the minimap rail only while the transcript overflows one page; if
  content fits the viewport, hide the rail even when two or more markers exist.
  Exception (D269): while earlier history is withheld above the mounted window or
  an older page is still on the host, the rail stays visible with its
  earlier-history continuation regardless of marker count and overflow
- Click the earlier-history continuation: run the same grow-then-fetch
  escalation as reaching the top. It is labeled and disabled while a page loads,
  never shows a message preview, and disappears once the whole history is loaded
  and mounted
- Center the minimap stack inside the unobstructed vertical span below the
  46px titlebar and above the docked composer. As marker count grows, compress
  marker pitch and spacing so every marker remains inside that span rather
  than entering the native window drag region
- Follow-scroll requests from stream events and content resize are coalesced to
  at most one pending animation frame. A new token cannot cancel and recreate
  already scheduled follow work.
- An upward manual scroll takes priority over a pending follow frame, including
  sub-threshold trackpad movement that remains close to the bottom. Downward
  scrolling re-pins only after the viewport returns within 48px of the bottom.
- Minimap content resize checks only overflow. Message-position measurement is
  reserved for scrolling, marker identity changes, and viewport resize, so a
  streamed content height update does not scan every message twice.
- Context compaction never removes, collapses, or replaces visible message
  rows. It adds one non-message divider row per compaction, anchored after the
  last message that checkpoint covers; the row ends whatever assistant turn it
  falls inside. An anchor that is loaded but hidden sits after the nearest
  preceding visible row (or leads the projection); only an anchor absent from
  the loaded messages is not drawn. The
  `new_context` tool is a normal tool call and reaches the processing group like
  any other.

### 7.5 Accessibility

- `role="log"` container
- `aria-live="polite"` for new content announcements
- Each user message and composed assistant turn: `role="article"` with
  `aria-label` describing sender
- Thinking uses a button disclosure with `aria-expanded` and `aria-controls`;
  the localized label distinguishes Show thinking from Hide thinking, and the
  collapsed panel is hidden from accessibility and focus traversal
- The minimap is a localized navigation landmark; every marker is a button
  labeled with its message sender
- The marker nearest the reading position exposes `aria-current="true"` and
  keyboard focus opens the same preview available on pointer hover

### 7.5a Global session content search

- The existing global search input matches session titles, project metadata,
  and indexed user/assistant message text across all host-visible sessions.
- Group matches by session, show the complete matching-message count, and
  preview up to two snippets with localized sender labels, timestamps, and
  literal keyword highlighting. Metadata matches have a distinct badge.
- Each body preview shows the sentence or line containing the first match,
  using Chinese/English sentence punctuation and line breaks as boundaries.
  Preserve the complete sentence when it fits 180 characters; longer sentences
  use an ellipsized window that always includes the entire query. Render the
  whole bounded preview with normal wrapping, including on narrow windows;
  line clamping must never hide the matching text. Matches have a clearly
  visible background highlight in both light and dark themes.
- Keep archived sessions hidden in empty-query recents and discoverable through
  an explicit query. Exclude deleted sessions. Body-bearing untitled sessions
  remain discoverable through their content.
- Load more continues host session pagination; a renderer's loaded sessions or
  the old 50-session/100-message limits cannot truncate discovery.
- Clicking a message snippet closes search, opens its original conversation,
  and scrolls to the clicked message's matching rendered text with a visible
  literal highlight. A heading with body matches selects its first snippet;
  metadata-only headings use ordinary session navigation. Mouse and keyboard
  must select the same target ID, including individual assistant fragments.
- Old targets load a bounded 60-line original `UiMessage` window centered on
  their stable ID. The selected message keeps complete text beyond the usual
  display cap. Render the same transcript, Markdown, message actions, and
  composer; do not open a separate reader. Preserve the live cache separately.
  Reading continues in both directions by scrolling alone: approaching the top
  fetches the previous page and approaching the bottom fetches the next one, so
  the reader never presses a control to see what comes next. A forward page
  that reaches the newest message ends the historical range and live output
  resumes in place, below the rows being read. A failed forward page stops
  automatic paging and offers one explicit retry. The existing latest-message
  control and a new turn return to live output. Actions on an old message
  prepare canonical input before editing, retrying, or branching.
- Ordinary history and search use one retained-session reading view, shared
  with subagent details. A nested answer reveals its owning Task and opens the
  existing details dock at the answer, even when the parent is outside the page.
  Do not silently ignore targets that have no top-level transcript row.
- Hidden Markdown URLs, syntax, and file-chip paths map to their visible source
  owner. Highlight and scroll to that element when the raw query has no literal
  rendered text. Preserve normal Markdown and file/link interactions.
- Canonical changes with unchanged IDs must invalidate stale reading content.
  Preparing edit/retry/branch inputs must also account for partial history and
  display-limited text, even when the selected message is already visible.
- Release bottom following on a search jump. Brief layout corrections may keep
  the selected text visible, but stop on a real reading gesture. Composer focus
  must not move the transcript. A missing target reports failure without jumping
  to an unrelated message; stale requests must not override a newer target.
- Preserve the query in memory when closing/reopening search. Debounce queries
  and reject stale results and errors after a new query, closure, or navigation.
  Loading and failure states must not masquerade as an empty result.
- Keep page, settings, and command results available. Arrow keys and Enter
  navigate session headings, snippets, Load more, and the existing result
  types. IME composition Enter must not activate a result; Escape during
  composition must not close search, including events bubbling from its input.

### 7.6 MVP constraints

- Global search locates a matching message inside its original conversation
  (ADR session-content-search). An independent in-transcript find bar remains
  outside this scope.
- No inline message branching tree; regenerate variants remain linear per user
  root turn. Session-level Create branch produces an independent conversation
  row instead of adding tree chrome inside the transcript.
- The minimap renders when at least two eligible turn markers exist **and** the
  transcript content overflows one viewport (scrollHeight > clientHeight), or
  whenever earlier history remains unmounted or unloaded (D269).
  Each visible user message creates one marker; all contentful assistant
  fragments until the next user message create one AI-response marker anchored
  to the first contentful fragment. Tool-only rows do not create markers or
  split an AI response, and a one-page transcript never shows the rail.
- Marker previews are capped at 280 source characters and are display-only
- Derived visible rows, minimap rows, and activity grouping share the immutable
  `messages` projection with the Composer context inspector. After warm-up, an
  ordinary same-shape delta updates indexed changed rows without rereading
  unchanged message bodies or rebuilding completed groups. This applies to the
  normal 100-row page and deliberately loaded full histories, and to foreground
  and background session caches. Shallow array copies
  remain permitted; cold loads and structural changes may rebuild the projection.
  Structural appends reuse cached content facts for unchanged immutable messages,
  including delegate answers, instead of rereading and trimming completed text.
- Completed rows and unchanged parts within a large active turn/activity group
  retain their render boundaries. Deferred presentation consumes one immutable
  projection snapshot. Older-row and child updates, terminal re-keying, Copy,
  disclosure state, minimap previews, session switching, and reader-owned scroll
  positions must remain fresh; performance reuse must not hide these changes.
  Event-to-DOM latency, long tasks, and heap samples are diagnostics, not a
  hardware-independent timing guarantee.

---

## 8. MessageBubble

### 8.1 Purpose

Single message render — either user (plaintext) or assistant (markdown streaming).

### 8.2 Anatomy

**User message:**

```text
+------------------------------------------+
| plaintext message content                |
|                    timestamp · edit icon  |
+------------------------------------------+
```

**Assistant message:**

```text
+------------------------------------------+
| [Thinking ▾]                             |
|   separate reasoning markdown (optional) |
| ──────────────────────────────────────── |
| [markdown rendered content]              |
|   code blocks: mono, bg-inset           |
|   inline code: mono, bg-inset           |
|                    timestamp             |
+------------------------------------------+
```

### 8.3 Layout

- Max content band: 760px default, user-resizable via dual edge handles
  (D439 / ADR 0277). Assistant, tool, decision, and structured assistant-error
  rows follow the band; error cards fill their message column without a second
  fixed width cap. User plates stay `min(82%, 600px)`.
- The live band is `min(available pane, preferred)`. Collapsing the sidebar
  no longer tightens a 640px ceiling; the outer pane stays fluid and the
  width transition follows the sidebar dock.
- Dual 12px handles sit on the band edges: invisible at rest; hover/focus
  reveals a short 2×40px capsule mixed from `--ds-text-primary` (18% dark /
  12% light). Dragging lengthens it to 56px at a slightly stronger mix.
  Double-click resets to 760px. Arrow keys step the width; Home restores the
  default; End fills the pane.

- User: right-aligned, theme-neutral soft plate (`color-mix` on primary ink,
  never a fixed accent tint), borderless, `radius-lg-plus` with a tighter
  bottom-right corner, capped at `min(82%, 600px)` so short prompts read as
  chat turns rather than full-width blocks. The plate shrinks to the
  prompt's max-content rather than stretching to that ceiling; inline file
  chips use a definite 240px name cap so a pasted file plus a short prompt
  stays compact. User body is plaintext with
  preserved hard newlines (`white-space: pre-wrap`);
  only trailing/leading composer trim is applied, never internal newline
  collapse. Serialized `@path` file references render as compact leaf-name
  chips matching the composer node (icon + ellipsized name; canonical path in
  the tooltip and accessible name). An app-staged paste the host resolves
  inside this session's scratch `pasted/` directory shows its original
  clipboard leaf (the staging UUID prefix removed) while the canonical path
  stays in the tooltip, accessible name, and sent text; a user file that
  merely has a paste-shaped name keeps its own leaf. An image the draft named inline (`inlinePath`
  on the attachment) renders as the same compact image chip at that position in
  the body, so a sent message keeps the order the Composer showed. An image
  attachment without a recorded position continues the message text instead of
  heading it on a line of its own. Hovering or focusing the chip reveals the
  bounded data URL
  (`fs/readImageDataUrl`) in a read-only preview card above it (below it when
  the chip sits at the top), and an unresolved load leaves the chip alone. Activating a viewable-image chip opens the shared image dialog (the §11.8 modal) on the contained ref at that image's position among the message's viewable images; any other attachment chip keeps the files-tab path. A
  referenced
  conversation (`kind: "session"`) renders as a chat-icon chip labeled with the
  shared reference label and the referenced title; the tooltip and accessible
  name come from the catalog, and activating it opens that conversation
  (§20B). Bare path tokens in message text recognize Unicode letters and
  digits. In user-message prose,
  these are candidates only: show a chip after the existing `fs/resolveRef`
  lookup confirms a real file. Pending, missing, or failed lookups preserve
  the exact original text, including `使用llama.cpp`. Explicit `@path` refs
  and structured attachments retain their existing chips without speculative
  lookup. At most 32 unique candidates per message are checked, with four
  concurrent lookups across visible rows; additional candidates remain text.
  Confirmation is scoped to the message text, workspace path, and session; changing
  any of these discards old results and cancels queued work. Newly created
  files are reconsidered when the message remounts or its scope changes, not
  by polling. Non-ASCII filenames, spaces, and Windows drive/backslash paths
  remain whole candidates. User-message paths outside the allowed roots stay
  plain after verification, while assistant references and tool paths remain
  clickable. Clicking an absolute local path outside the allowed roots opens that
  exact file in the host file tab's user-link mode — no completion, no access-limit
  report — while a reference that matches nothing still reports itself. Home paths
  stay plain.
  Clicking a chip
   completes the reference through `pi-desktop/fs/resolveRef` — the whole open
   project is searched, its group's folders primary first (ADR 0263) — and opens
   where it resolved: a project file in the bundled `pi.file-manager` work-panel
   view (the host `file:` tab when that view is unavailable), a session-scratch
   or attachment file in the host `file:` tab, and a `.html`/`.htm` page of the
   primary folder in the side browser. A primary-folder file is addressed to the
   view as a project-relative path and a sibling-folder file as an absolute one,
   which is also how scratch and attachment files are addressed. A resolved
   image chip resolves and opens the same way. A chip whose reference
   matches nothing opens nothing and reports itself; an absolute local path outside
   every allowed root opens directly in the host file tab's user-link mode instead of
   reporting the access limit. The OS default application
   is no longer what this click does.
  HTTP(S) URLs remain inline text links. Bare URLs preserve balanced parentheses
  in paths, queries, and fragments; an unmatched closing parenthesis wrapping
  the URL in prose stays outside the link. Sentence punctuation immediately
  after a closing URL parenthesis stays outside as well; suffixes such as
  `(draft).html` remain part of the URL. Plain clicks — including markdown
  links, autolinked URLs, inline-code URLs, and remote images — follow the
  persisted Link open destination setting (Work panel browser by default, or
  the system default browser). Right-clicking a link opens a body-level
  context menu with Open in default browser, Open in work panel, and Copy
  link address. Modifier clicks (Ctrl/Cmd/Shift/Alt) continue to open
  externally. Long URL links wrap
  within the plate and keep logical-start alignment instead of inheriting the
  browser's centered button text. They stay part of the selectable message
  text: a drag across the plate selects the URL with its surrounding prose,
  and copying that selection keeps the URL, even though the link is a button
  and chrome buttons are otherwise unselectable.
- Assistant: transparent surface, left-aligned, markdown rendered at full
  content width. Workspace file paths in that markdown are previewable:
  inline code, markdown links, and bare path tokens (with a known
  extension) complete and open like a chip against every folder of the open
  project (ADR 0263): the resolved file in the bundled
  `pi.file-manager` view (the host `file:` tab without it), a `.html`/`.htm`
  page of the primary folder in the side browser, and nothing plus a report when
  the reference matches no file. Local markdown images render
  inline via the same contained data-URL channel, with a chip fallback.
  Unprefixed relative paths
  resolve from the workspace root; `./` and `../` resolve from the workspace
  root in chat, and from the viewed file's directory when previewing a
  markdown document in the files tab. Parent escapes stay inert.
- Thinking: separate lightweight disclosure above the answer with no card
   background or outer border. Its Brain/chevron trigger uses secondary text,
  and the expanded markdown is indented by a subtle theme-token left rule. It
  is never concatenated into answer markdown.
- Hover actions: quiet icon-only action chips under the bubble — Copy on idle
  assistant turns; Fork, Regenerate, and the direct anchored Rebuild context here entry on completed
  assistant turns where rebuild is available for the session; Edit and
  Delete on user turns. A streaming assistant turn omits its Copy action until
  the response settles. Assistant rows expose no Edit and no Delete in
  any form; deletion lives exclusively on the user turn's trash menu.
  The user-turn Delete chip never deletes immediately. Which scopes apply
  is host-authoritative: clicking the chip queries the host for that
  anchor's delete options (`session/deleteMessageOptions`), selected from
  the canonical transcript with the same anchor rule and turn boundary as
  scoped deletion itself — "Delete current version only" only when the
  turn's canonical family holds multiple versions, "Delete this turn"
  always for a valid anchor, and "Delete after this turn" only when rows
  follow the anchor turn. The renderer never derives availability from
  rendered entries, page truncation, or a window `hasMoreAfter` flag:
  same-turn tool/delegate/system/compaction/steering/nested rows do not
  create an after scope, and a real later turn counts whether or not it
  is loaded in the current window. Rendering never queries; the query
  runs on click only, duplicate clicks while it is in flight are ignored,
  and a failed query (including an older host without the method) opens
  no menu and no confirmation. The revision scope names the
  host-resolved active revision from that answer, never a row-local
  guess. When the host returns more than one scope, the chip opens a
  small trash menu with those items (ADR 0349). When exactly one scope
  applies — a single-version last turn with nothing after it, however
  long its same-turn trace — the click opens that one scope's
  confirmation directly and no menu is rendered. Before the click the
  trigger always carries menu semantics (`aria-haspopup="menu"`,
  collapsed), because availability is unknown until the host answers.
  The menu opens below its trigger and right-aligned to it
  (`align="end"` on the shared `AnchoredMenu` default side; the caller
  passes no side): when below-space cannot fit the menu inside the window
  viewport, the shared primitive flips it above the trigger instead. The
  window viewport is the only bound — a below-side menu may overlap the
  top of the composer dock rather than avoiding it, and stays clickable
  there.
  - Delete current version only — shown only when the host reports
    multiple canonical versions. Asks for confirmation, then removes
    only the current version's branch, including that branch's suffix, via
    the `"revision"` scope with the host-resolved active revision as
    `expectedRevision`.
    On success the pager switches to the adjacent previous version, or to
    the next version when there is no previous one.
  - Delete this turn — asks for confirmation, then removes the whole turn
    in every version via the explicit `"turn"` scope, so no version
    remains reachable from the UI. Later independent turns stay. This
    confirmation is shown in every path: from the menu, and directly from
    the chip when it is the only applicable scope.
  - Delete after this turn — when the host reports rows after the anchor
    turn, asks for confirmation, then removes everything after this turn
    via the `"after"` scope while keeping this turn itself. This scope is
    offered only from the user row's trash menu above; the assistant
    bottom toolbar carries no delete entry (its Copy, Fork, Regenerate, and
    Rebuild actions remain).
  A protected collaboration row in the selected range refuses the delete
  whole and leaves the transcript unchanged. Chips
  render the glyph
  alone: the label is carried by `aria-label` plus a themed hover/focus
  tooltip 8px above the chip (compact raised shadow, not the composer glow),
  never as visible caption text (D137). Right-aligned
  for user turns, left-aligned for
  assistant turns; visible on hover/focus-within. Regenerate truncates the
  durable transcript to the nearest preceding user prompt and re-runs that turn
  in place instead of appending a duplicate branch. When more than one
  variant exists, a ChatGPT-style `current / total` pager on the root user
  turn switches archived branches without losing history (D109). After
  Retry/Regenerate starts, the root user turn remains in the live transcript
  and owns the pager whenever `revisionCount > 1`; replacing the assistant/tool
  tail must not move or detach that pager from the user bubble. The pager is
  part of the message action toolbar: hidden by default and revealed together
  with Copy on row hover or keyboard focus. Right-clicking anywhere in the
  transcript — a user message, an assistant turn, tool output, or the empty
  space below the last turn — opens the selected-text menu, and only when a
  real selection is inside the right-clicked surface: Copy writes the exact
  selected text, Quote appends it to the composer draft as a blockquote and
  focuses the composer with the caret on a fresh unquoted line below the
  quote, ready for follow-up typing without touching the quoted lines. An ordinary right-click never fabricates a selection:
  with no prior selection the gesture leaves the text unselected (the
  transcript claims the pointer gesture so the platform cannot apply its
  right-click word selection) and opens no menu. The pointer must land on
  the selected words themselves: a right-click on unselected words of the
  same paragraph — or on a button or empty background — cancels the old
  selection, browser-like, and opens no menu at all, as does a collapsed
  caret or a selection outside the right-clicked surface. Edit, Delete,
  Regenerate, Branch, and revision paging stay on the hover toolbar and are
  never duplicated in the menu; Annotate and Open side chat stay retired
  (ADR 0268). Copying from the menu reports through the toast host because
  the surface closes as soon as the item runs.
  Fork creates and activates an independent session whose snapshot ends at the
  selected assistant response, requires an idle source, and leaves that
  source's transcript, live runtime, and provider cache state untouched (D134).
  Opening a user-message editor must hydrate canonical history before seeding the
  draft when the loaded transcript is partial or display-limited. Never seed an
  editable draft from clipped display text. Failed reads keep the editor closed
  and show an error; stale reads after navigation or a new turn cannot open it.
  That hydration seeds only the editor's local draft: merely opening the editor
  must not load all history into the live view, and cancelling it leaves the
  live transcript, its cache, the history window, any reading view, and the
  retained pane untouched. Opening reads only the target row — one bounded,
  uncapped single-target query, validated to that exact user row — and never
  restores complete history merely to seed the draft. Submitting an edit or
  retry still prepares canonical input through the publishing path, unchanged.
  Slash invocations still seed their original typed command.
  Edit belongs to the user turn: it swaps the prompt bubble for a focused
  composer-radius editor filled with `--ds-tile-deep` (the same 8% mix as a
  user bubble) so it stays distinct from the pane without an outer shadow.
  Transcript rows paint-contain and the scroller clips overflow, so a
  composer lift would be cut off at the plate edges (D297: in-flow surfaces
  use tone, not stroke). Focus paints an inset 2px accent ring. The editor
  is the main composer's input surface — atomic inline `@name` chips with
  the same representation, image hover and modal preview, and shared
  clipboard, drop, and picker intake — bound to a local edit draft that
  never reads or writes the main composer draft; Escape or Cancel drops the
  local draft unchanged. Stored attachments hydrate as chips: a chip that
  still names its placed marker round-trips at that position, an unnamed one
  appends as a removable chip, and deleting a chip drops its attachment from
  the resend. Localized Retry and Cancel sit in a 28px footer
  (Escape cancels, Cmd/Ctrl+Enter retries; both shortcuts are ignored during
  IME composition, preserving the draft). Opening it widens the
  user column to the assistant reading width and hides the action toolbar.
  Retry runs the Regenerate path with the current text in the same session,
  even when the text is unchanged, so the replaced prompt and its whole
  answer tail are archived as a D109 revision and the pager walks back to
  the original exchange (D274).
- Tool-mediated assistant output uses one visual turn from the preceding user
  message to the next user message. Intermediate provider message boundaries
  remain visible as ordered markdown fragments around activity disclosures but
  do not create additional meta rows or action toolbars. The single Copy action
  copies all contentful fragments in order; Fork and Regenerate target the last
  contentful fragment so existing durable transcript semantics remain intact
  (D157).
- Assistant meta: optional model badge under the answer — shown only
  when the fragment itself is displayed (§7.4 completed-turn
  visibility); metadata alone never draws it. The compact
  Codex-style context inspector lives in the composer right toolbar,
- Assistant meta: optional model badge under the answer. The compact
  Codex-style context inspector lives in the composer right toolbar,
  immediately left of the model × reasoning chip, and otherwise mirrors the
  newest assistant turn that reported usage (D347). Occupancy, remaining
  capacity, and used/window counts are that turn's newest usage-bearing own
  assistant message (the last model request), using
  `input + output + cacheRead + cacheWrite` (D355; `output` already carries the
  reasoning tokens, so `reasoningTokens` is a subset and never added again).
  They are not the sum of every model call in the visual tool-loop. After a
  rebuild or its undo, while its persisted checkpoint estimate is
  newer than any provider measurement, those same leading figures use the
  checkpoint's after estimate instead. The turn total (`This turn` /
  本轮合计） is separate: the summed usage of the latest usage-bearing own
  parent turn. The model-usage row (`Provider usage` / 模型用量） is separate
  again: the cumulative provider usage of the whole own main session,
  including earlier transcript pages, folded by physical operation identity
  (`addUsage` operation dedup) so a re-reported request counts once, and
  excluding child-session rows. Its reasoning value is the summed subset of
  its summed output, stated as reported and never added into any total. Its
  cache hit rate is `sum(cacheRead) / sum(input + cacheRead + cacheWrite)`,
  where `inputTokens` excludes both cache read and cache write. Neither the
  turn total nor the cumulative model-usage row is ever replaced by a
  checkpoint estimate; when no measurement exists they state that rather
  than a synthetic zero. The inspector is hidden until usage exists or an
  installed checkpoint estimate supplies a current figure.
  percentage and omits the redundant `Context` label; the leading figure
  (ring arc, percentage, token label, popover heading, tooltip, and
  `aria-label`) follows `settings.contextUsageDisplay` — `"remaining"`
  (default) or `"used"` — so the ring fills by `remainingRatio` or
  `usedRatio` accordingly. Low capacity changes the semantic color based
  on remaining capacity (remaining ≤ 25 % warning, ≤ 10 % critical)
  regardless of display mode, without making color the only signal.
  Clicking the trigger (or activating it from the keyboard) toggles a
  non-modal panel whose heading follows the same display-mode figure,
  followed by used/window counts, unboxed turn/speed summary values, and the
  elapsed session time. Three compact timing rows show request-to-first-response
  wait, streamed model response time (thinking plus answer), and top-level tool
  execution time, each with its share of the session span. Network/provider wait
  and streamed response are separate; parallel top-level tools count overlapping
  time once, and nested delegate timing is excluded. Older messages retain the
  existing response duration for the model row but cannot contribute request
  wait. Model usage is compressed into one inline summary row carrying the
  cumulative exact input/output/cache/reasoning values of the whole own
  main session (earlier pages included, operation-deduped, child rows
  excluded) and the cache hit rate `sum(cacheRead) /
  sum(input + cacheRead + cacheWrite)` when cache-read metadata exists.
  Tool usage is
  compressed into one aggregate row showing tool types, calls, and estimated
  tokens; per-tool rows, share bars, source badges, and the explanatory
  estimate note are intentionally omitted from the default view. Rows below
  the heading share one muted-label / tabular-value rhythm separated by
  spacing; the popover keeps its floating-layer edge and draws no inner
  section rules (D297). Generation speed is one session average in tokens
  per second across the whole session's settled own assistant responses —
  the same canonical totals as subagent speed (`basis: "request"`: the
  provider's full reported output count, reasoning included as reported,
  over each complete request's dispatch-to-response-completion span, summed
  as `sum(tokens) / sum(durationMs)`), never the latest turn alone, and not
  updated while a response is streaming. Its label stays ordinary
  (`Generation speed`); hovering the label explains that the figure is the
  supplier-reported output tokens per full model request time, including the
  wait for the first response and excluding tool execution. Child-stream
  rows belong to child sessions and never join the parent's figure; failed,
  aborted, and in-flight turns never contribute. Only valid historical
  stored `request` totals — unversioned, with integer token/sample counts
  and a finite positive duration — join the figure; versioned, malformed,
  or fractional-count totals and totals on the retired client-estimate
  (every revision), stream, or unmarked bases are treated as absent, never
  mixed and never recalculated. With no usable sample the value is `—`. The
  context-window total uses the same effective model window as the agent
  sidecar: a published models.dev `limit.context` replaces a legacy 128k
  generic binding seed, while a non-default per-model Advanced value remains
  explicit. Unknown models use the provider's generic default window. The
  panel is portaled to the document body as a fixed viewport overlay, flips
  above or below the trigger, clamps its horizontal bounds to the
  conversation pane — the work panel's native browser/plugin surfaces
  composite above every renderer layer, so anything crossing the pane's
  right edge would be covered regardless of z-index (D357) — and
  repositions on scroll, window resize, or conversation-pane geometry
  changes (sidebar and work-panel toggle, resize, and entrance animation
  are observed through a pane `ResizeObserver`, since none of them emit
  resize or scroll events) so no clipping ancestor or native surface can
  hide it (D103, D184, D244, D347). A newer provider measurement supersedes
  the checkpoint estimate, returning the leading figures to actual usage.
  When the active session has an installed context checkpoint, the panel adds
  one muted summary line for the compaction count and newest summary's
  estimated token cost; while the checkpoint estimate governs, the panel also
  labels its leading figures as estimated after rebuild. That estimate is read
  from the persisted checkpoint chain on session open, so a reload keeps it
  until a newer provider measurement exists. The transcript still shows one
  row per compaction (D203).
  While the inspector is open for a local session whose retained window
  starts after the first physical row, earlier timing history is read once
  through `sessionGetStatistics` (`pi-desktop/session/statistics`) with
  `messageBefore` at the retained window's physical start, and the returned
  rows are folded exactly once through the existing `sumSessionTiming` fold;
  the host's `startsWithBoundary` is applied as the prefix seam when the
  earlier totals merge seam-aware with the live window. The boundary token
  is the durable window's first-row id, read by the API from the durable
  `session.get` response before live rows are merged and carried with the
  window — never `state.messages[0]`; it is supported for local sessions'
  latest physical window only, not announce-order rank scopes. On anchor
  mismatch the host fails with `1008` / `STALE_BOUNDARY`, a visible error
  state with no fallback. The supported consumer holds the returned rows
  in an active read-only rows model for the current open panel's lifetime
  only: they are not written to the central store and do not join the
  legacy 16-entry cross-session timing cache; closing the panel or
  switching sessions clears them. Prefix statistics and the current live
  window merge by canonical message id, keep-last at the first slot, and
  fold once through the existing JavaScript fold. A retained older live
  window legitimately overlaps the prefix: the live row's newest value
  wins and its timing/usage count exactly once — overlap is neither an
  error nor a double count. A duplicate id inside the host response
  itself remains a protocol error at validation (the host guarantees
  canonical ids) and never reaches the fold. Explicit unsupported answers
  keep the existing legacy totals and pager cache unchanged. A real error
  shows live-window figures only with the partial marker. This turn and
  whole-session cumulative figures follow the canonical fold above,
  including the corrected duplicate-id value: a main id repeated across
  1000 raw physical lines counts once, where the legacy pager may
  double-count it from its cross-page seam behaviour — a known delta on
  that figure, never preserved as correct, and no full-field bit parity
  with the legacy pager is claimed.
- The panel keeps one cohesive action footer with two separate controls for the
  visible session — Rebuild context and Undo rebuild. Neither footer control
  appears in the chat stream or on a rebuild row. The sanctioned exception is
  the per-message anchored entry on a completed assistant turn's
  action bar: **Rebuild context here** is a direct action, not a menu — it
  asks no confirmation and no projection choice, and dispatches with the
  turn's last durable message as the inclusive anchor (runtime §5.1a). Both
  request operations under **D671** and **D672** (ADR 0344) and read their
  state from one shared rebuild-lifecycle
  source that is restored on startup; neither keeps an independent optimistic
  stack. An idle request starts at once, a streaming request is accepted and
  queued to the next safe turn boundary instead of being refused, and each
  control keeps a queued state until the matching `compaction_end` settles it.
  Rebuild never asks for a summary or a model call. Undo is enabled exactly
  while that shared source reports one active rebuild; it is disabled otherwise,
  including after a successful actual compaction, and the footer explains that
  the compaction replaced the view (the copy is UI-owned). Undo restores the
  latest actual compaction prefix plus later raw rows, never an older rebuild
  projection; after it settles no rebuild row remains and a second undo stays
  disabled until a new rebuild. A failed, refused, or oversized operation of
  either kind reports the failure while the active context stays unchanged.
- Beside the Rebuild control there is no mode control and no other
  projection choice, in this footer or anywhere else — not in the anchored
  entry, the slash menu, the command palette, a shortcut, the context
  status surface, or an error or recovery path. Every entry point
  dispatches the same single direct action: new manual requests carry no
  `mode`, a `mode` still supplied by an older caller is ignored, and
  `/rebuild` gains no slash argument, so no invocation can change the
  projection. The installed projection splits history through the latest
  positively finalized assistant answer, inclusive, from the unanswered
  tail after it (builtin-commands §4); rows after a frozen cut or an
  anchor stay verbatim raw. Undo rebuild, the lifecycle source, and the
  queued state are unchanged.
- Gap: 12px vertical padding between consecutive message rows (denser than
  consumer chat, closer to WorkBuddy task transcript); assistant turns add a
  little extra bottom air so a completed answer separates from the next prompt
- Font: text-base (14px) for body; text-sm (13px) mono for code
- Tool activity: tool-name classification selects a semantic 15px icon;
  `fork`, `fork_agent`, `fork_task`, and `fork_session` use the GitFork branch
  icon instead of the generic tool glyph.

### 8.4 States

| State | Appearance |
|---|---|
| Streaming | transparent like a completed turn — no left rail, no reserved inset, no whole-turn `--ds-tile` (D323); content grows. The tile belongs only to a subagent/delegation card (D319) |
| Thinking streaming | disclosure open; answer bubble omitted until answer text exists |
| Complete | transparent full-width markdown; no streaming chrome |
| Error | Compact assistant error card in transcript; localized summary and stable code share one header with the details disclosure; details still opens to redacted provider response, provider/model IDs, and copy action; the card offers localized Continue and accessible Dismiss actions. Dismiss affects renderer-only visibility keyed by message id and preserves the original UiMessage/host transcript. Configuration failures show Open settings. The session-scoped failed-turn recovery card is a fallback for terminal failures without a structured assistant error, so both cards never render for one turn |

### 8.4a Context compaction row

Not a bubble: a full-width divider between transcript rows, drawn after the last
message its checkpoint covers.

- One centered label — how many times the session has compacted — with no
  hairline on either side (D297); the label and its vertical spacing alone
  mark the checkpoint.
- A second muted segment states the summary's estimated token cost, or that no
  summary was generated (the no-summary family).
- `--ds-text-muted` at `--text-2xs` with tabular numerals; the detail segment
  steps up to `--ds-text-secondary`. Margins match the transcript's row rhythm.
- `role="separator"`. No actions, no hover state, no selection, no disclosure.
  Nothing about a checkpoint is editable, so the row is informational only.
- At most one rebuild row is drawn: the one active context rebuild. A later
  rebuild moves that row to its new checkpoint instead of adding a second
  row, undo removes it, and no older rebuild row resurfaces. A
  `context_restore` inverse checkpoint draws no rebuild row and is excluded
  from the ordinary compaction count; earlier compaction rows keep the label
  and detail described above (**D671**, amended by **D672**, ADR 0344).
- The rebuild row uses the same centred-muted label and vertical rhythm, and it
  is one static `role="separator"`: no disclosure, caret, expanded statistics,
  or checkpoint generation number. When the checkpoint's persisted
  `details.contextUsage` estimate records a reduction, the label states that
  reduction rounded to a whole percent; an older or metric-less checkpoint
  keeps the plain rebuild label instead of inventing a figure. A checkpoint
  recorded under an older projection choice keeps the label that choice
  already had — `task_flow` keeps its current copy, and `message_flow` adds
  one mode segment, the zh-CN copy being
  `上下文已重建 · 消息流 · 精简约 {{percent}}%`, with the English copy naming
  the message-flow projection in the same order; a missing recorded mode on
  legacy data reads as `task_flow`, and an older record whose boundary was
  only inferred keeps its conservative placement. A checkpoint installed by
  the single direct action (the hybrid projection) uses the generic rebuild
  label — no mode segment is invented for it — including the recorded
  reduction above when its estimate records one, and the plain generic
  label only when no readable reduction was recorded. The percentage is
  the same overall boundary saving in every case. No projection counts are shown in the row; the
  persisted projection statistics remain for diagnostics only.
**Main-session handoff row (ADR 0360).** A checkpoint whose mark carries
`mainHandoff` identity is drawn instead of the generic rebuild row and
takes precedence over it: one centred disclosure head in §8.4b's language
(rebuild rows carry no other identity segment), collapsed by default,
whose label states only the handoff's generation (no reduction figure
and no other identity segment).
Expanding the row states no generation statistics or other recorded
figures — no duration, sends used, context usage, savings, or trigger
snapshot — even when the mark fully populates them; the expanded body
is only the summary, and expanding is the only moment the summary is
fetched, through
`pi-desktop/session/get-handoff-summary` with the mark's exact identity
(`checkpointId`, `generation`, `throughMessageId`); the fetched text
renders through the dedicated restricted-Markdown body (sanitized, no
raw HTML, no loaded resources, inert links) under a section head naming
the bytes with one copy control copying the whole text, every character.
The body is lazy: nothing is fetched while the row is collapsed, the
collapsed line carries no snippet of the summary, and there is no hover
preview. A loaded body is cached for the row's lifetime, so reopening
shows it again without a refetch and never empty while the read
validates; collapsing or unmounting discards a late response, and an
identity change discards the cache. A `null`, non-exact, or failed read
shows an explicit unavailable state with a retry control inside the
expanded body — it never invents text and never paints another
checkpoint's body. The renderer never persists
the fetched text anywhere: no transcript row, no settings, no durable
copy — the checkpoint retained tail remains its only home. The row is a
labelled `role="group"` disclosure like §8.4b's, anchored after the
mark's boundary row; undoing the handoff checkpoint removes it with the
rebuild line it replaced, and a later manual rebuild supersedes it by
the ordinary §8.4a active-line rule. While the attempt that will install
it is running, the turn instead draws the live handoff activity node from
the `handoff_activity` event — labelled with its generation, attempt and
limit, elapsed from its real start (the live clock must advance while
the attempt is held) — which settles to its one terminal frame
(`completed` / `failed` / `cancelled` / stale / disposed). A
`completed` frame never draws as a footer: the installed checkpoint
row is its permanent trace. A `failed`/`cancelled` frame draws as a
temporary result, visible once per operation for
`HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS` (10s) from its end, then
expires; closed-run freshness state keeps a later run (including a
resumed delegate segment) from resurrecting an earlier run's stale
success or terminal.
No phase renders a visible numeric trigger line. The optional trigger
figures (resolved token threshold, estimated next-request context, and —
only when the runtime stated a real provider measurement behind the
estimate — latest measured context) remain only as invisible
`data-threshold-tokens` / `data-estimated-context-tokens` /
`data-latest-measured-context-tokens` attributes on the single-line
activity node. They are raw component readouts frozen for the life of
one operation (identical on generating, retrying, and terminal frames);
the renderer never sums or reconciles them, never derives one from
another, and treats any malformed snapshot value as rejecting the frame
whole at parse time. At reduction time a terminal frame with the same
operation identity and a lawful terminal phase still settles its
operation even when its snapshot numbers differ from the first frame's,
retaining the snapshot the operation first stated; only a non-terminal
frame that disagrees is ignored. A frame that omits the snapshot (an
older producer, a non-token trigger, or an unanchored estimate) carries
no such attributes and no figure.


### 8.4b Delegated-task handoff checkpoint

A delegate's accepted self-handoff, drawn inside the delegation's own
transcript tab in 8.4a's visual language — a centred muted label between the
rows it separates — because it is the same fact: the earlier working history was
replaced. These rows govern an installed delegate handoff, from either
era: historical `SubagentHandoff` submissions (ADR 0357 keeps them
decoding and rendering) and any accepted persisted submission, **and** a
runtime-owned rollover (ADR 0357), which installs its summary without a
tool call and draws here at its actual boundary — after the last
persisted child row the installed context absorbed. New and legacy
checkpoints are numbered together by their position among accepted
handoffs of the tab being read; a boundary with no durable installed
record behind it draws no row, and absorbed rows are never replayed to
fabricate one. The durable checkpoint record on the parent `Task` row
(spec §5.1c delegate passage / ADR 0333) remains the parent transcript's
only evidence: the latest installed generation and boundary, with no
synthesized parent-side history.

- Only a persisted acceptance is a checkpoint. The runtime records
  `details.accepted: true` on the result of a submission it installed; a call
  that is preparing, running, or was refused is not one, and keeps the ordinary
  tool row with that row's own lifecycle state. No status is encoded in the
  checkpoint's text.
- `--ds-text-muted` at `--text-2xs` with tabular numerals, like 8.4a. The row
  says only which checkpoint it is: one label stating the checkpoint and its
  position among the accepted handoffs of the tab being read. No second
  segment previews the handoff — the delegate's words belong to the body, not
  to the collapsed line — and the label never restates pending/completed
  state.
- The label is centred on the transcript column, and it is the head's only
  in-flow content: the caret is drawn outside that flow, pinned to the row's
  trailing edge with its lane reserved by symmetric inline padding. Revealing
  the caret on hover, focus, or open therefore never shifts the title off
  centre, and expanding leaves the title where it was, above the body.
- The row is a disclosure: the head is one button with `aria-expanded` and an
  `aria-controls` relationship to the body, reachable and activatable from the
  keyboard, with the caret revealed only when the row is engaged or open.
  Nothing in it is editable; the expanded body's copy control is the row's only
  action.
- Semantics: a labelled `role="group"`, not 8.4a's `role="separator"`. A
  separator makes its content presentational, which would remove the expand
  control from the accessibility tree. The collapsed and expanded checkpoint
  root carries its source message id (`data-message-id`), so it can anchor a
  prepend like an ordinary tool row.
- Body (runtime-owned rollovers): the summary exactly as installed, read
  from the durable checkpoint record (validated against the carrying
  `Task` row's delegation and source call, anchored at `throughRowId`
  and drawn only while that row is loaded) — no generation duration,
  sends used, usage, or trigger-snapshot figures are stated above the
  body, even when the record's validated `handoffActivity` timing is
  present; the framing is runtime-fixed text,
  not delegate prose, so the body states the summary the rollover
  installed. It renders as safe Markdown (the renderer's sanitized path),
  not as raw HTML, under the same section head and whole-text copy control
  as the legacy body below. (Legacy accepted submissions keep the authored
  plain-text rule below; a runtime-owned summary is model prose written
  for reading, so it takes the Markdown path the main conversation's own
  replies take.)
- Body (legacy authored submissions): the whole handoff the delegate authored and submitted, under the same
  labeled section head every tool detail block carries (§9.3): a localized
  heading that names the bytes and one compact copy control that copies the
  full handoff — every character the delegate submitted, never the visible
  slice — with the shared copied feedback. The heading never repeats the
  checkpoint title that already sits above the body. The delegate wrote the
  handoff in whatever form it chose — prose, bullets, a plan — so there is no
  field list and no localized label per section: the authored line breaks,
  indentation, and list markers are preserved (`white-space: pre-wrap`)
  instead of being interpreted. The submitted text is untrusted model output,
  so it reaches the reader as a React text node, never as HTML or parsed
  Markdown. Nothing in the row is shortened or clamped: the body always shows
  every character the delegate submitted.
- Wire field names, raw arguments, and result JSON are never printed; the row
  reads the call's `handoff` argument and the result's `accepted` flag only.
- Historical termination rows (retired — ADR 0358): a persisted
  `SubagentTerminate` result recorded `terminated: true` draws as one
  static centred muted line in this section's checkpoint-divider
  language (`role="status"` with its localized label) — no disclosure,
  no raw arguments, and no ordinary tool-row lifecycle. Any other
  `SubagentTerminate` row (still preparing or running, refused,
  errored, or a call that shared its turn and recorded
  `terminated: false`) keeps the ordinary tool row with its own status;
  termination is never inferred from the call alone. The tool is no
  longer declared on any delegate request; these rows are read-only
  history and no stored transcript is rewritten.
- The ordinary tool row above and below it is unaffected, including its
  running spinner, failure state, and disclosed details. A refused or otherwise
  failed submission is the one row whose disclosure is only its failure:
  opening it states the reason the runtime refused it, and nothing else — never
  the `accepted` verdict, a reason code, any other recorded field, or the raw
  payload. Extra diagnostics the result happens to carry are suppressed here
  rather than drawn as sections, because the record of a submission is its
  verdict and the explanation is the whole answer a reader expands for. This
  suppression is scoped to this built-in's own row: every other failed tool
  keeps the ordinary failure rule below.

### 8.5 Accessibility

- User: `aria-label="User message"`
- Assistant: `aria-label="Assistant message"`
- Thinking trigger exposes localized Show/Hide labels, `aria-expanded`, and an
  `aria-controls` relationship to the reasoning panel
- Context inspector trigger (composer toolbar) is keyboard focusable, exposes a
  localized remaining percentage and token count, carries `aria-haspopup="dialog"`,
  `aria-expanded`, and an `aria-controls` relationship to the panel, and opens
  the same compact summary on click or keyboard activation; Escape or a click
  outside closes it and returns focus to the trigger
- The inspector panel is portaled to the document body and positioned in
  viewport coordinates, but its horizontal clamp is the conversation pane: the
  work panel's native browser and plugin surfaces composite above every
  renderer layer, so a panel that reached the panel column would be covered
  whatever its z-index. When the pane is narrower than the panel, the popover
  narrows with the pane instead of crossing that edge.
- Timestamps: `aria-label` with full time string, visual shows relative time
- Right-click menus are `role="menu"` with `role="menuitem"` rows, arrow /
  Home / End navigation, Escape / Tab / outside-press / scroll-behind
  dismissal, and an accessible name (`chat.messageMenu`). Focus returns to
  whatever the right-click interrupted. While editing a user message, Copy
  and Quote act on the selected draft text; a collapsed draft caret opens no
  menu. Saved-message Edit, Delete, and revision actions stay on the toolbar
  and are reachable once editing ends.

### 8.6 MVP constraints

- No message reactions
- No edit user message (deferred)
- Copy assistant answer excludes thinking text

### 8.7 Markdown & code rendering (implemented)

Renderer: `apps/desktop/src/components/Markdown.tsx` + `apps/desktop/src/lib/shiki.ts`
+ prose styles under `.prose-chat` / `.code-block` in `styles/prose.css`.

- **Streaming without jank**: runtime content chunks render directly, without a
  second renderer-side typewriter or animation-frame state loop. Source splits
  into top-level blocks via the same remark/GFM/math grammar used for rendering;
  raw source slices preserve CRLF and offsets. Each block renders through a
  memoized `<ReactMarkdown>`. While streaming only the tail block re-parses
  (incremental parsing from the last block boundary); an unclosed math fence
  retains its entire body in that tail, including blank lines. A Mermaid fence stays in the normal source-code presentation
  until its matching closing fence arrives; partial streamed diagrams never
  enter the diagram parser. Splitting is skipped entirely for a message that
  declares a link or footnote definition, wherever it sits: definitions resolve
  across the whole message, and footnotes also number, reuse and back-link
  across it, so the message renders as one parse context and gives up per-block
  memoization for as long as it streams.
  During active streaming, unmatched trailing emphasis/strikethrough markers in
  the current tail receive temporary closing markers for rendering. An
  incomplete link renders its label text without any destination, an incomplete
  image is omitted, and unmatched inline code or math delimiters, fenced code,
  indented code, raw `<pre>` bodies, and glob text stay literal; a math
  delimiter that a completed inline code span or fence already owns is not
  unmatched. Which bytes are code is decided by the same block grammar that
  renders the tail, not by line indentation, so an indented or unclosed fenced
  block nested in a list item or blockquote — where the marker is relative to
  the container and may not start the line — stays literal too, while a loose
  list item's own paragraph keeps its repair. A tail that opens display math
  without a closer renders its bytes instead of entering the math renderer. The
  derived text is never stored,
  copied, searched, or used for source offsets: any anchor on the presented
  tail resolves back to the original bytes, each kept character keeps its own
  offset, and only the temporary closing markers clamp to the end of the text
  they close. Completed and stopped messages render their original Markdown.
  Ambiguous table and heading prefixes can still reflow while the tail grows.
- **Bounded large content**: transcript linkification uses one shared per-tree
  budget of 128 Ki UTF-16 code units, at most 512 file candidates and 256
  generated links; one file candidate is at most 512 code units, while URLs
  have their separate 16 Ki candidate limit. Exceeded ranges remain verbatim
  text, and each new conversion starts with a fresh budget. Markdown skips
  synchronous full-source formatting above 128 Ki code units. During streaming,
  an oversized unparsed tail stays verbatim while any trusted stable prefix
  remains formatted; a message above the full-source bound stays verbatim after
  streaming ends. The visible localized notice explains the display downgrade.
  Searchable/copyable source and source offsets continue to use the complete
  message. Smooth text release stops above 32 Ki code units. Shiki returns to
  plain text before splitting when code exceeds 100,000 code units, 800 lines,
  or a 2,000-code-unit line; tool output uses the same guard. Tool text blocks
  longer than 32 Ki code units show one UTF-16-safe page at a time, with a
  possible extra code unit where needed to keep a surrogate pair together, and
  localized previous/next controls. A live output follows its latest page until
  the reader navigates away. The tool block's Copy action still copies the full
  result.
- **Plugins**: `remark-gfm` (tables, task lists, strikethrough, autolinks),
  `remark-math` + `rehype-katex` (inline `$…$` or `\(…\)`, display `$$…$$`
  or `\[…\]`). Raw HTML is
  parsed by `rehype-raw` and immediately constrained by the extended
  `rehype-sanitize` default schema; only the renderer-owned audio/video/source
  additions and the `math-inline`/`math-display` classes on `code` (which keep
  TeX `\[…\]` in display layout) are admitted. KaTeX's Vite-inlined WOFF2 fonts
  are allowed by the renderer's `font-src 'self' data:` CSP directive.
- **Copying a formula (D619)**: a selection that covers rendered math reaches
  the clipboard as the TeX it was written in — `$…$` inline, `$$…$$` on its own
  lines, each run widened past any run inside the formula the way a code span's
  fence is, so a formula carrying a literal `$` still reads whole. Inline stays
  the narrow run because an inline formula's TeX can carry a newline, and a
  `$$` run at the start of a line opens a flow block and swallows the
  paragraph. KaTeX paints every formula twice (a MathML tree and a visual one), so
  the platform's own copy wrote both renderings and never the source
  (issue #414). `lib/selection-tex.ts` reads the TeX back out of the MathML
  `annotation` and grows a cut that lands inside a formula to the whole formula;
  `hooks/use-copy-tex.ts` is the single document `copy` listener the shell owns,
  and the transcript's right-click Copy reads the same selection through the
  same module. Only the formulas are rewritten: the reduced clone is read back
  through `Selection.toString()`, the serializer a copy itself runs, and read
  inside the element the selection came from, so the cascade deciding that
  reading is the live one. The prose, lists, tables and code blocks that share
  the selection therefore read exactly as the platform already read them — the
  chrome a copy leaves behind included, whether `base.css` marks it
  `user-select: none` by selector or it is inert only by inheriting the shell's
  default. A selection with no formula in it is left to the platform entirely;
  nothing else is tested, because Chromium raises a copy inside the selection
  it derived the event from, so a whole selection reaches the clipboard as its
  source however deep in it the event was raised. The copy writes one flavour,
  `text/plain`: taking
  the event over drops the platform's `text/html` too, and none is written back
  — the reduced clone is app markup, so it would carry the `user-select: none`
  chrome the text reading drops, and carrying the rendering instead would paste
  every formula twice, KaTeX's stylesheet being the only thing that hides the
  MathML tree. A rich paste target falls back to the plain text.

  Math boundaries remain parseable after copying: touching inline fences get
  one separator, and every prose dollar in the copied text is escaped, together
  with backslash runs that would otherwise escape a fence.
  Annotation whitespace is preserved; widened multiline inline math uses a
  literal `<span>` wrapper to prevent a flow opener when pasted at column zero.
  TeX newlines are not flattened because they can terminate `%` comments.
  The wrapper is Markdown source in `text/plain`, not a `text/html` payload;
  compatibility with external editors that disallow inline HTML is not promised.
  Regression coverage checks both copy entry points and Markdown round trips
  for adjacent formulas, prose dollars on either side, formatting wrappers,
  line/block boundaries, padding, and multiline math including TeX comments.

- **Mermaid diagrams (D165)**: a completed `mermaid` fenced block in assistant
  answer prose renders through the official Mermaid package. The dependency is
  dynamically imported only when a diagram approaches the viewport; Mermaid's
  global theme configuration and render calls are serialized. Diagram source
  is capped at 20,000 characters and graph edges at 500. Strict security,
  protected configuration keys, disabled HTML labels/links, and a second
  DOMPurify SVG-profile pass precede insertion. Unsafe external/media elements,
  `foreignObject`, event-capable links, and URL attributes are removed. Invalid
  or oversized input falls back to a readable source view. The toolbar toggles
  diagram/source and copies the original source; light/dark theme changes
  re-render the SVG. Thinking prose deliberately keeps `mermaid` fences as
  source code so a collapsed reasoning trace cannot start diagram layout.
- **Syntax highlighting**: Shiki singleton with the JavaScript regex engine
  (no wasm), themes `one-light`/`one-dark-pro` following `data-theme`.
  A coding-focused local catalog exposes 48 canonical grammars plus common
  aliases; each grammar lazy-loads on its first matching fence tag with a
  plain-mono fallback until ready. Tags outside that catalog remain readable
  plain text instead of pulling the full Shiki language distribution into the
  application. The canonical catalog is `astro`, `bat`, `c`, `cpp`, `csharp`,
  `css`, `dart`, `diff`, `docker`, `dotenv`, `go`, `graphql`, `groovy`, `hcl`,
  `html`, `ini`, `java`, `javascript`, `json`, `jsonc`, `jsonl`, `jsx`,
  `kotlin`, `lua`, `make`, `markdown`, `mdx`, `mermaid`, `nginx`, `php`,
  `powershell`, `prisma`, `proto`, `python`, `ruby`, `rust`, `scala`,
  `shellscript`, `sql`, `svelte`, `swift`, `terraform`, `toml`, `tsx`,
  `typescript`, `vue`, `xml`, and `yaml`. Streaming code re-tokenizes only
  changed lines by chaining GrammarState (per-line cache), so per-frame cost
  is constant regardless of block size.
- **Code block chrome**: `.code-block` single-surface card (radius-md-plus,
  no border since D297 — a `--ds-tile` plate; dark `#282c34`, light `#fafafa` — matching One Dark Pro /
  One Light editor bg). Header is transparent (language tag left, copy right);
  body `pre`/`code`/token spans have **no nested background**, so Shiki token
  colors sit on the one card surface. Body text at text-sm-plus /
  leading-relaxed with horizontal scroll and tab-size 2.
- **Prose**: calmer chat density — body at text-base / leading-prose with
  pretty wrapping; heading ramp h1 `text-xl` (no underline since D297) → h2
  `text-lg-plus` → h3 `text-lg` → h4 `text-base-plus` → h5/h6 `text-base`
  secondary; blockquotes are a soft `--ds-tile` plate with no rule (D297);
  hr is pure spacing; lists use quieter markers and flex task
  rows; inline code gets a soft gray tint and no border; tables drop cell
  borders for a `--ds-tile-deep` header and zebra `--ds-tile` rows and wrap
  in `.table-wrap` (rounded shell, header row, even-row wash, hover wash).
  The wrap and table fill the transcript width; cell text wraps
  (`overflow-wrap: anywhere`) so many columns or long tokens do not force a
  horizontal scrollbar. `overflow-x: auto` remains only for unbreakable
  content.
  Display math sits in a subtle inset plate. Thinking prose reuses the same
  hierarchy at text-sm-plus / secondary color.
- **Light theme**: paper-quiet surfaces — links use soft underlined ink
  (not hard black/blue), inline code `#f2f2f2`, fenced code cards use One
  Light `#fafafa` (no nested wash / drop shadow), blockquotes `#f6f6f6`,
  tables on white with `#f3f3f3` header / `#fafafa` zebra. Dark fenced code
  uses One Dark Pro `#282c34`.
- **Links**: plain click previews in the work panel; modified click keeps
  `target="_blank"` so main routes through `shell.openExternal` after the
  http(s)/mailto allowlist (D330); in-window navigation stays blocked.
- **Long transcript behavior**: `.thread-scroll` keeps native scroll anchoring
  (`overflow-anchor: auto`): the row the reader is looking at is held while an
  older page or a grown mounted window adds height above it (ADR 0331), with one
  bounded fragment hold for the two states the platform does not cover. The
  scroller's furniture (history status, later boundary, first-commit spacer,
  runtime status lane, retry row) is excluded from anchor candidacy so the rows
  behind it cannot move with it. `.message-row` and `.tool-activity-group` carry
  their real height (no `content-visibility` estimate), and offscreen Mermaid
  diagrams defer loading and layout until they approach the viewport.
- **Bounded first commit**: activating a session whose history exceeds the
  initial mount budget mounts only the newest entries in that commit, with a
  spacer holding the remaining scroll height, and expands to the steady-state
  window on the next frame. The gate is derived during render from the session
  being painted; deciding it from an effect instead makes the switch mount the
  whole history, discard it, and rebuild it. The bounded commit also raises the
  settle veil (D287): late row heights (Markdown, code blocks,
  code blocks, images) are measured under it rather than painted.
  The veil is raised for a bounded first commit even when the pane's own first
  paint was empty, because the page that lands from that pane's revalidation is
  the one that needs the bounded commit; and it stays up while an initial
  older-page fill is still in flight, so the fill lands behind it instead of
  moving rows the reader can see.
- **First position, then continuation**: a pane's first frames are mounting
  geometry, not a reading position. Automatic history continuation therefore
  waits until the pane is visible, its content has arrived, the bounded
  expansion has committed, and the veil is gone; a reader's own scroll gesture
  bypasses that wait. This is the same rule the scroll handler and the top
  boundary observer share, so neither can page older history for a reader who
  never left the newest turn.
- **Bounded mounted history**: the mounted history is a trailing window over the
  loaded history, not all of it. Reaching the top escalates in two stages —
  mount more of what is already loaded, and fetch an older page only once the
  window covers all of it. Both stages add height above the reading position and
  both are anchored, so the continuation those commits trigger only advances while
  the pane still owes the viewport content, and a reader resting at the top is not
  handed page after page.
  A mounted history row is keyed by its turn's last fragment, so a page boundary
  that cuts inside a turn does not re-key (and remount) the row being read. The
  window resets per session, and
  the spacer stays scoped to the first commit: a permanent spacer under the
  steady-state window would make the user scroll a blank viewport to reach the
  growth trigger. `content-visibility` alone does not bound this cost — it skips
  layout and paint for offscreen rows while retaining their React trees, Markdown
  ASTs, and highlighting tokens.
- **Upward-reading hold (ADR 0331)**: native anchoring holds the reading row for a
  grown mounted window and for a page prepended above the viewport. Two states it
  cannot hold - `scrollTop === 0`, where the platform performs no adjustment, and
  a page whose boundary cuts inside an assistant turn, where it anchors on a box
  other than the fragment in view - are covered by one hold: the visible fragment
  (a `data-message-id`, not the outer turn box) and its viewport offset, recorded
  before the commit that asks for the height and applied once in that commit's
  layout phase. The write is measured against the layout the browser already
  produced, so the two never compensate twice, and it is not a per-frame loop.
  While a page is in flight the hold follows the reader's own scroll events; it is
  dropped when the pane hides, when a turn re-bottoms the transcript, and on
  search navigation. Every upward commit holds the row within 1 px, asserted per
  frame by `scripts/e2e-upward-anchor.mjs`. The history status row also keeps a
  constant height (its label stays mounted and is hidden), because a furniture row
  that resizes above the reader moves every row below it on each page.
- **Minimap describes mounted rows**: the minimap resolves a click by finding the
  marker's `data-minimap-id` node inside the scroller, so its message markers are
  built from the mounted entries. Built from every loaded message while the window
  withholds older rows, it would draw dashes whose click target does not exist.
- **Withheld history is stated, not hidden** (D269): message dashes stay
  mounted-only, and everything above the window is represented by one dotted
  continuation control that triggers the same escalation. Without it the rail
  disappeared exactly when navigation was most needed — a bounded tail holding a
  single tool-heavy turn has fewer than two markers and often does not overflow.
- **History advances on boundary visibility** (D269): the top loading row is
  observed inside the scroller with the same near-top threshold the scroll handler
  uses, and through the same continuation rule, so the two triggers cannot drift.
  An underfilled tail page, a page whose fetched rows all land outside the
  mounted window, and a window transition can leave `scrollTop` untouched, so a
  scroll-only trigger could never fire again. A collapsed scroller, a pinned
  overflowing transcript whose `scrollTop` has been reset to 0, and a pane that
  has not yet established its first position are not treated as "at the top", so
  opening or revealing a session cannot page back to the start. The rule is the
  first position or the settle veil: before the pane has settled, the only
  continuation allowed is the initial fill of a newest page shorter than the
  reading viewport, measured and applied while the veil still covers the
  scroller. A reader's own scroll gesture is a position on its own and continues
  history immediately.
- **Main-window pages select top-level records** (ADR 0335): the main transcript
  reads `session.get` with the `main` scope, so a newest page holds top-level
  physical records only and a delegation's `parentToolCallId` rows never fill —
  or force extra reads out of — the pane. The budget counts selected top-level
  records, not canonical visible rows: internal system and empty rows still
  occupy a page and the renderer still decides what it draws. Physical
  `messageStart`/`messageEnd` and the per-scope `hasMoreBefore`/
  `hasMoreAfter` flags keep their meaning, so anchoring, paging, and search
  navigation are unchanged. The walk recorded for E2E-207a — opening a session
  by reading backwards until a top-level row entered the window — is historical:
  it remains what an unscoped read does for legacy callers, and the main pane no
  longer needs it because its pages contain records it can draw.
- **Search targets inside a delegation** (ADR 0335): `session/searchContext`
  keeps its physical address, so a nested hit resolves to the child row and
  the physical answer still returns `navigationParent`, the direct parent
  `Task` call. The renderer then opens the dock on that chain's `delegation`
  scope, and the reader's existing main range is put back exactly as it was —
  the pending jump never replaces or retargets the main view. An already open
  tab for the chain is reused and keeps its own key and mounted surface, so the
  focus follows the tab the request landed in, named by the chain's root
  `delegationId` rather than the call id that asked.
- **Minimap hover cost**: dash magnification is applied by writing a custom
  property per dash, and dash centers are measured in a separate read-only pass.
  Reading a dash's geometry inside the same loop that writes to it forces one
  synchronous layout per dash on every hover frame. The measurement is refreshed
  when the marker set changes and whenever the rail's own box resizes: the rail's
  height derives from `--composer-dock-height`, which the composer republishes as
  its draft grows, so dashes move without a marker change or a window resize.

#### Markdown table actions

Every rendered Markdown table has its own compact toolbar: Copy as Markdown,
Download as CSV, and Expand table. Copy preserves inline Markdown and column
alignment and produces a standalone table even inside a quote or list. CSV
contains the displayed cell text, UTF-8 with BOM, quoted fields, and CRLF rows;
quotes and cell line breaks are escaped, and formula-leading nonnumeric cells
are exported as text. Clipboard failures produce an error toast.

The expanded view uses a modal dialog with the existing theme tokens, a scrollable
table with visible scrollbars whenever either axis overflows, opaque sticky
headers, and copy/download controls. Columns retain
readable minimum widths; narrow previews scroll horizontally instead of crushing
short labels. It follows streamed rows,
contains keyboard focus, closes with Escape or Close, and restores focus to its
trigger. Native work-panel surfaces remain hidden while the modal is open.
Tables retain their existing inline layout and link/file actions. No editing,
sorting, new settings, persistence, or host protocol is introduced.

---

## 9. ToolCallRow

### 9.1 Purpose

Lightweight inline disclosure row showing a semantic tool action, its primary
argument hint, status, and a readable rendering of the result. It follows D071
and is intentionally not an elevated card.

One contiguous tool/search/thinking segment between progress paragraphs is the
ordinary activity group, and it draws no fold of its own: the turn's process
header is the only disclosure above the rows, so an open process shows the
segment immediately with every row keeping its own detail disclosure. A `Task`
delegation card is a row of that same group, so delegated work is presented in
place rather than moved into a second container. No item payload opens itself: a
tool, hosted-search or plan row stays a header row until the user opens it,
whichever item of the group it is, with the `TodoWrite` checklist as the one row
whose payload opens with the turn. Compact keeps every tool/search payload closed.

The process header shows `Processing · 12s` while active or `Processed for 12s`
after completion, plus one tool count and a bounded issue count when the turn had
issues. Expanding it reveals the ordered activity rows and their independent
result disclosures. A failed child
remains an error on its own ToolCallRow but does not make the group or whole turn
terminally failed; terminal agent errors remain owned by the assistant error
surface. A user action on an item or the process collapse rail
claims that level without toggling it, so streaming and completion
never reverse the chosen state or close around focused/selected content.
Elapsed labels use compact automatically carried units: seconds below one
minute, minutes plus seconds below one hour, and hours plus minutes (and
seconds when non-zero) from one hour onward. Zero-value units are omitted, so
`90m` is rendered as `1h 30m`.

### 9.1a Tool presentation acceptance

A tool is not delivered when it can be called. Its user-visible experience —
what the reader sees, when, and what happens next — is part of the tool's
design, chosen before implementation, not a renderer added after the schema
and backend are done. The per-tool rows in §9.3 record those choices; this
section states the rules they were chosen under and does not restate them.
It is normative, not mechanical: the type system forces a new `ToolAction`
through every exhaustive `Record`, but reusing the generic `use` action (or
silently inheriting a surface) compiles, so a reviewer checks that a new
tool carries its surface decision here — a §9.3 row, a domain component, or
an explicit generic fallback — rather than trusting the build.

- **Start from the user's task, then pick a surface.** Before any structure:
  what is the reader trying to do, and what result, action, state, or next
  step do they need to see? When should it be visible and how does it
  update? What does the reader *not* need shown? Only then choose the
  surface: a tool row with expandable blocks, a domain document/code/diff
  view, a domain state projection, or the explicit generic fallback. The
  shape the tool returns is not the shape of the screen — a mechanical field
  table or JSON dump is never the default delivery.
- **The surface follows the need; no surface is mandatory.** A tool whose
  call is the experience gets an ordinary row (this section's tool-row
  rules below). A tool whose point is durable state gets a projection of
  that state instead of a call record. `TodoWrite` is the standing example:
  the reader needs the plan — completed, current, and pending items with an
  overall progress ratio — not the `todos[]` schema, so the checklist
  renders the host-committed snapshot as a progress line and state rows,
  and the structured data serves state sync only. No tool is forced to add
  an expandable row, `Raw`, `Input`, a dedicated icon, or a `ToolBlock` kind
  to justify its existence, and no existing tool's data protocol changes to
  satisfy a visual preference.
- **Floor vs. recipes.** Two different things must not be conflated. The
  floor is universal: fidelity to the declared authoritative source,
  accurate state and error reporting, permissions and safety, inert
  rendering of source text, accessibility and i18n, consistency with the
  shared surface the reader is already in, and honest evidence (below).
  The recipes are defaults, not a ceiling: the `Read`/`Grep`/`Skill`
  pattern — a plain tool row whose body is the result itself, ordinary
  `ToolBlock` kinds, shared icons. They are the starting point for a new
  tool row, and no more. When the user's task proves a recipe insufficient,
  extend with a domain component, layout, or interaction; reuse needs no
  quota of cases to justify itself, and neither does a justified extension.
  Shared primitives (`components/ui.tsx`, per `apps/desktop/src/AGENTS.md`)
  remain mandatory for generic controls; a domain component for domain
  state complements them and is not a rival primitive.
- **Declare the contract from the experience side.** The producer contract
  states, for the chosen surface: its audience, which half of the envelope
  is authoritative (`content` text or structured `details`), and how the
  visible state derives from it. `details`-first is the common case, not a
  rule: text-first contracts (`Skill`'s document, the
  `ReadParentConversation` page) carry their body only in `content`, and
  counter-only `details` beside them must never displace or impersonate that
  body. A count states what it counts — messages returned on this page are
  not a match total — and nothing repeats what the surface already states.
  Dynamic, plugin, MCP, and unknown tools take the explicit generic
  fallback unless a surface is deliberately chosen for them.
- **Tool-row surface rules (only when that surface is chosen).** Identity is
  matched on the exact bare name with its namespace boundary stated
  (`functions.` stripped, a plugin source prefix never promoted to a
  built-in), never by suffix resemblance, and localized in both catalogs.
  The glyph comes through `ToolActionIcon`/`data-icon` and must fit the
  action semantically — an existing Lucide glyph may be shared, but a
  recognized built-in the reader must tell apart gets an explicit mapping
  instead of silently inheriting the generic wrench. Hint and chips are
  read from the declared source, never invented from argument echoes. A
  successful body is the result itself: no unconditional `Raw` disclosure
  and no `Input` fields beneath it (`Read`/`Grep`/`Skill` pattern); `Input`
  shows only an argument the reader needs that the surface does not already
  express, and `Raw` remains the existing collapsed diagnostic for unknown
  payloads — no second "calling details" container is invented. Main and
  child sessions render through the same pipeline; a tool that exists only
  in child sessions still gets its full row there.
- **Faithful, inert, complete — on whichever surface.** Preserve the
  producer's order and roles; render source text as plain text or through
  an existing safe renderer, never as executable HTML or Markdown.
  Structured bodies are shape-validated before they earn trusted rendering
  (roles, counts against lists, flag types). A malformed or partial result
  degrades to the generic rendering with its returned text kept verbatim as
  unparsed diagnosis where that aids debugging — never fabricated roles or
  counts, and never the same bytes twice. Every applicable outcome has a
  defined behavior: normal, empty, error, malformed, oversized, plus
  pagination, truncation, partial, cancelled, and pending where the
  contract has them. `hasMore` (more pages exist) is never worded as
  content truncation, and a combined producer flag earns no generic chip
  until its semantics are proven. The key error sentence stays visible and
  is never replaced by counters or codes. Text beyond the producer's own
  bound is withheld with a visible note rather than silently dropped, while
  a legal result within that bound renders in full — a generic bound must
  not eat it. The parent read's role-labeled conversation body is this
  section applied, not a template: not every tool's body is structured
  fields.
- **Evidence follows the surface.** Acceptance uses the test levels in root
  `AGENTS.md` §12 and recording per §16 there — always the representative
  user path through the *chosen* surface. The click-through requirement
  (`ToolRow` head click → `aria-expanded` → body) applies only to the
  tool-row branch. A domain projection instead proves a real call or update
  producing its visible state, including completed and failed states; a
  todo checklist is never forced to prove itself through a tool-row probe.
  Isolated SSR or block-only rendering proves a body, not an interaction,
  and must not be reported as one.

The mapping points (kept as a list, not a table, so it stays a pointer
rather than a second catalog):

- Producer contract (name, arguments, chosen surface, `content`/`details`
  semantics): the runtime tool definition, e.g.
  `packages/agent-runtime/src/parent-conversation.ts`.
- Display action, identity, summary (tool-row surface):
  `apps/desktop/src/lib/tool-display.ts`.
- Icon, action and running verbs (tool-row surface):
  `apps/desktop/src/features/chat/transcript/shared.tsx` (`ToolActionIcon`),
  `apps/desktop/src/components/icons.tsx`, the `packages/i18n` catalogs.
- Presentation (blocks, chips, projection state): the tool's mapping in
  `apps/desktop/src/lib/tool-presentation.ts`.
- Tool-row rendering, copy affordance, row head:
  `apps/desktop/src/components/ToolDetails.tsx`,
  `apps/desktop/src/features/chat/transcript/ToolRow.tsx`.
- Domain projections: the domain component and the block/state that feeds
  it, e.g. `apps/desktop/src/components/tool/ToolChecklist.tsx` fed by the
  `todos` block.
- Per-tool record and scenario coverage: §9.3 below;
  `docs/spec/06-delivery/04-e2e-test-plan.md`.

When a path moves, update its line here and nowhere else.

### 9.2 Anatomy
```text
[sparkle] Processed for 12s  3 tools                 [›]
          ├─ [file] Read /src/foo.ts                    [›]
          ├─ [search] Grep TODO  24 matches             [›]
          ├─ [terminal] Bash pnpm test  exit 1   • Done  [›]
          │  3 passing
          └─ [bot] Task Wait  1 subagent  • Results arrived  [›]
```

- The leading Lucide icon and the visible name are the tool's own identity, and
  the pair never changes with the call's state: a known tool keeps the name the
  model called (`Read`, `Bash`, `Edit`, `Grep`), never a progress or past-tense
  label, and a generic, plugin, or MCP tool keeps its formatted raw name
  (`Issue Tracker Create`), never a generic "Using". The localized generic word
  is used only when the call carries no name at all.
- A call the model has named but is still writing arguments for shows only that
  identity — its icon and localized name — breathing softly together. It states
  no summary, chips, caret, spinner, status wording, or preview until the call
  executes, and once its arguments are complete the same row waits still, still
  claiming no outcome. Execution then takes the row over in place: same id, same
  position, same creation time, the existing running/success states.
- Lifecycle is stated once, on the right, and nowhere else: a live row shows the
  row spinner, a settled row names its state beside a toned dot (`Done`,
  `Failed`, `Denied`), and the identity on the left carries no running colour or
  pulse. A delegate control row (`TaskWait`, `TaskList`, `TaskStop`) keeps its
  own fixed name and puts the subagent count and its wait outcome on the right,
  the backend-owned outcome outranking the generic lifecycle label. `TaskSteer`
  keeps the same fixed-identity rule with its own label (`Task steer`) and a
  standard `Sent` state: the head names the tool identity, the delegate's agent
  badge, and the one live delegation's conversation title as its summary —
  never a delegation id and never a roster count (ADR 0337).
- The built-in Browser plugin tool (`plugin_pi_browser_Browser`) is the one row
  whose head names its action: `Browser` plus the per-action label (`Open page`,
  `Read page`, `Screenshot`, `Click`, `Fill`, `Run script`, `Console`, `CDP`),
  never the raw plugin name. An unknown action falls back to the plain `Browser`
  identity, and any other tool whose name ends in `Browser` keeps the generic
  formatted-name presentation. The collapsed summary is per-action and bounded —
  a running call reads only its arguments, never scripts, typed text or session
  ids.
- A provider-hosted search round follows the same identity rule: the globe and
  the kind's own name (`Web search`, `Open page`, `Find in page`) hold for the
  whole round, the right edge states `Searching the web` while it searches or
  `Web search failed` when it did not complete, and the query, sources and
  source count stay in the head and body either way.
- The process header owns elapsed time plus the turn's tool and issue counts and
  stays in the transcript after completion. In Detailed it starts open while the
  turn is active and closes on completion only if untouched; compact-hidden
  thinking never creates an empty row, and the segment between two progress
  paragraphs is not wrapped in a second header.
- Tool/search payloads stay collapsed in both modes until the user opens them; no
  row auto-opens, so a reasoning leaf never selects an earlier tool. The
  `TodoWrite` checklist is the exception, and live
  thinking follows its own disclosure policy and never opens sibling payloads.
  closes on completion only if untouched; completed groups otherwise start closed.
  Compact groups start closed. A singleton has no group header.
- Tool/search payloads stay collapsed in both modes until the user opens them; no
  row auto-opens, so a final thinking item never selects an earlier tool. Live
  thinking follows its own disclosure policy and never opens sibling payloads.
- The processing group spans the full available assistant column, so expanded
  result details keep a usable width even when the header or payload is short.
- The visible label is the tool's own identity, never a lifecycle verb: the
  action's icon plus the tool's name (`Read`, `Bash`, `Edit`) for a known tool,
  and the formatted raw name for a plugin, MCP, or unknown tool. Presentation
  tables (`TOOL_ACTION_KEYS`, `TOOL_RUNNING_KEYS`, `LIFECYCLE_*_KEYS`) may still
  name progress in aggregate surfaces such as the activity group, but they never
  select a row's identity.
  A built-in with no action of its own still has a localized identity
  (`SubagentHandoff` reads as its catalog name, not its protocol identifier);
  the protocol name stays the tool's name on the wire and in the row's
  `data-tool-name`. An unknown tool with no summarizable argument falls back to
  its display name as its hint, so the head would print that name twice: the row
  drops that repeat rather than broadening the hint rules.
  `ReadParentConversation` follows the same identity rule; it is its own
  action (`parentRead`, exact bare name only — never the file-read action),
  so its row glyph is the quoted-message icon (`MessageSquareQuote`, named
  `data-icon="parentRead"`) shared by main and child sessions alike, instead
  of the generic wrench; a merely similar plugin tool keeps the generic
  glyph. Its hint is the
  `query` keyword(s) it filtered by (a keyword batch heads as its
  comma-joined keywords; no hint without one); its chip states how
  many messages the returned page carried, read from the validated payload
  itself — never a match total, and never from the counter-only `details`
  alone. The producer's combined `truncated` flag earns no generic chip on
  this row.
- The primary argument is a clamped single-line hint. Natural-language
  descriptions use the UI sans face at the header size; structured commands and
  paths remain monospace.
- Result chips follow the hint: exit code (error hue), match/file counts,
  replacement count, Write byte size, Read line count plus its 1-based closed
  line range (`{lineCount},L{offset+1}-L{offset+lineCount}`), and `truncated`.
  The collapsed head carries no location badge: a scratch or external read
  still names the file and keeps its counts, and the location stays in the
  expanded body and the preview target. Read uses `offset` and `lineCount`
  from the returned window rather than `fileBytes`; if those fields are
  unavailable, it omits the read-size chip instead of presenting the
  whole-file size as the amount read. A successful exit earns no chip.
  The `truncated` chip follows `details.truncated` and appears only when this
  result was cut short, not when a Read window of a longer file was filled
  (D306).
- An `asktool` row is named by its localized identity, never the raw provider
  word. Its hint is the optional `description` the model wrote for the call —
  the same display-only argument a Bash row shows — read as one plain, bounded
  line; a question's Markdown belongs to the card and is never quoted in the
  head. A call whose `description` is missing, blank, or not a string states no
  hint at all: the row keeps its identity and never invents a summary from the
  questions or counts the ones it did not show (`(+N)`). Once the result carries
  matching `questions` and `answers`, an answered/total chip (`2/3 answered`)
  states the progress: the denominator is every question asked, while the
  numerator counts only the questions that carry an answer, so a skipped
  question stays in the total and is not counted as answered. The expanded body
  never repeats the hint.
- A path hint names the file: the row prints the last segment of the path and
  nothing else, because the hint is scanned rather than read and the name is
  what a reader matches on. A name too long for the row ellipsizes at the row's
  own right edge instead of being clipped away or rewritten, and a value that
  ends in a separator prints its last segment with that separator, so a
  directory never reads as a file. The whole value stays the rendered file
  name's own `title`, its file menu, its preview target and the row's
  screen-reader description, so hovering the file name still offers the raw
  absolute or relative spelling with its own separators. Only the rendered
  file name preview-opens: the stretching summary span around it carries no
  hover text and no click of its own, so the blank summary area and every
  other header cell keep the row's toggle. Nothing is measured to paint the
  hint: it is the same text at every column width, which is why a transcript
  of many file rows costs one line of text per row. A non-path hint is
  printed whole (clamped like every other hint) and is never reduced to a
  name.
- Live activity remains in the processing group, its latest row, or the
  dedicated runtime indicator; no additional status capsule is rendered.
- A workspace mutation's row ends with its own `+a/−d` pair, which is where the
  change's diff and rollback live too (§9.11): the transcript never grows a
  second collapsed row naming the same file.
- The disclosure chevron is quiet until hover/focus or expansion. A `TodoWrite`
  row is the one payload a turn opens by itself — its checklist is the live work
  the reader is watching — and the reader's collapse choice survives later
  streaming updates to that row.
- A `run` row's head reports the invocation status with a toned dot. A numeric
  Bash `exitCode` means the invocation returned normally, including non-zero;
  the exit code appears in its own chip. `Failed` means an explicit invocation
  error, denial, or no numeric exit code. Pending and running remain lifecycle
  states. Keep host `toolStatus: error` semantics for agent control flow; the
  row derives completed invocation status from the result payload. There is no
  collapsed copy control; expanded terminal panes copy the command and each
  output channel independently (D226 follow-up, §9.3/§9.10).
### 9.3 Expanded blocks

The expanded body is a list of labeled blocks, never a JSON dump (D192). The
pi-ai result envelope carries a structured payload in `details` and repeats the
result as text for the model. Which half is authoritative is decided per tool by its
producer contract (§9.1a): most tools render from `details` and never repeat the
text; text-first tools (a `Skill` document, the parent-conversation page) render
their body from `content` — either way no byte appears twice. One exception: on a failure the text blocks state the reason, and
`details` records only the verdict (a refusal's explanation beside
`accepted: false`), so that sentence is the reason a reader expands the row for.
When the record is nothing but that verdict, the sentence is the whole body: the
verdict fields and their untouched payload would restate the failure the row
already shows, so neither is printed. A failed `SubagentHandoff` takes that
further: its record is a submission verdict rather than content, so the
sentence is the whole body whether or not diagnostics came with it — never the
`accepted` verdict, a reason code, any other field, or the payload. This
suppression is scoped to that built-in's own row; every other failed tool keeps
the record it came with.

| Tool | Blocks |
|---|---|
| Read | `File content` — syntax highlighted from the file extension |
| Write | `Written content` — highlighted from the target extension. A successful Write also carries its own `editDiff` preview (operation `write`, status `added` for a newly-created file and `modified` for an overwrite): the collapsed head shows its +N/−N beside the counts, and the expanded body adds the same diff view an Edit preview shows. Only the `write`/`added` and `write`/`modified` combinations render; any other operation/status pair reads as absent, never as a diff. A workspace Write keeps its durable review record as the preferred evidence; the `Written content` body is unchanged |
| Edit | when a ReviewChangeCard owns the change (every workspace mutation, including `MV` and `REM`), the body is that record and nothing else: the card's +a/−d, its diff and its rollback, beside any `Note` the host reported as a warning. The record's own `path`, `root`, `tag`, `deleted` and echoed `ops` are not printed as fields and no `Raw` disclosure is offered, because they restate the change at lower fidelity. A scratch or permission-authorized external edit carries no durable record, so the body is the call's own `editDiff` preview instead: the same +a/−d and the same diff view, with no location badge in the collapsed head beside the counts, plus any host warning — and no rollback, which stays owned by the durable workspace record. An edit with neither record nor preview falls back to its stated `ops` as `Input`; a failed edit keeps its `Error` plus those `ops`, never a fabricated diff |
| Bash | `Command` (shell, highlighted) beside `Output` and `Errors` (error hue) as terminal panes (D226 follow-up, §9.10); each pane is labelled and copies its own bytes, and an empty channel is omitted rather than shown as an empty pane |
| Glob | `Files` — clickable workspace paths; a pattern that matched nothing states `No files matched` instead of a heading over an empty list |
| Grep | `Matches` — grouped by file with a `line` gutter and clickable path headings for `outputMode: content`; a clickable path list for `filesWithMatches`; `path` → hit count fields for `count`. An empty array in any of the three modes states `No matches` (or `No files matched`) as the answer: the payload's `count` and `truncated` are never printed in place of a body, and an empty-only list carries no heading above that sentence |
| TodoWrite | the checklist the call committed — a progress line from the host's own counts plus one row per item with its state and its 1-based position label (`#<n>`); never the serialized `todos` argument. Rows and counts come from the committed list in the result rather than the call's argument, so truncation and single-active-item demotion are what the reader sees. A cancelled item is neither completed nor outstanding: it leaves the ratio and is reported as its own count beside it. A list with no outstanding item names its state instead of printing `0/0` — `All N items cancelled` when every item was dropped, and a cleared note when the write emptied the checklist — and neither renders a progress bar. A cleared row still has a body, because a row's `aria-controls` must name the element it renders. The checklist is the whole block: nothing heads it but its own progress line, so no section heading and no copy control are drawn above it. Host `warnings` about the write (a truncated item, a demoted `in_progress`) print inside that card below its rows with no heading of their own — they qualify the checklist rather than opening a second section — while the model still receives them in the result text. A refused write keeps its `Error` note and no rows: an uncommitted list is never shown as the session's checklist |
| AskTool | a read-only review of the questions the call asked and the answers it recorded, under the session-language history title: one numbered question at a time with its selected answers or `Skipped`, localized progress, and left/right chevrons that are disabled at the first and last question without wrapping. A one-question call shows no navigation. The current question also lists every original option in source order; string and object options share the pending card's label/description treatment. When options are present there is no answer row: matching options and any custom answer (appended as the final entry) carry the selected-row tint and primary label (no checkmark, no start rail), and a skip still shows its hint; a question without presets keeps only its answer line. Options are static list items with no way to re-answer. A question's own Markdown is rendered as the content it is, and the payload's `questions`/`answers` arrays are never printed as JSON; copying the row still copies every question and answer |
| Skill | the loaded document as a card: the skill's name, the `location`/`references` it reported, and its body as Markdown. A failed call is an `Error` note instead |
| ScheduledTaskList/Create/Update/Delete | one row per automation under the `Scheduled task` heading: title, cadence, its clock, the weekly days **named in the session language** (the schema numbers them from Monday = 0, so a bare index is never printed), and enabled/paused |
| ToolSearch, NewContext, BrowserPreview, GenerateImages | the names they activated or matched, each name set listed once and read in the session language (the legacy `addedToolNames` carrier is used only when the row reports no `activated` list), or the prompts and written images the call carried. Historical `EnterPlanMode`/`SubmitPlan`/`EnterGoalMode`/`SubmitGoal` rows keep their stored rendering as transcript history (D670 / ADR 0343) |
| any host `notice` | `Note` — an error, warning or truncation notice stays visible after the blocks it qualifies; a routine informational notice is not printed in a successful row's body |
| any failure | `Error` — message plus code, listed first. A failure explains itself with the envelope's own sentence when `details` does not restate it; a text block that merely re-serializes `details` is never printed as a reason. The record it came with is listed beside its `Raw` disclosure — except when that record is only the refusal verdict the sentence already states (an all-false `accepted`/`success`/`ok`, nothing else): then the sentence is the whole body, and no verdict field or payload is drawn. A failed `SubagentHandoff` always keeps just that sentence, even when its record carries further diagnostics: for that built-in alone no field, reason code or payload is ever drawn. A failure that recorded no result states the `code` and `message` the row carries, or — recording neither — one localized sentence saying no reason was reported: it never opens on an empty body |
| Browser plugin (`plugin_pi_browser_Browser` only) | the curated per-action result: `navigate` title/address fields, `snapshot` page tree, `screenshot` captured image, `click`/`fill` target, `evaluate`/`cdp` returned value (`null`/`false`/`0`/`""` preserved), `console` entries — beside one closed `Raw` disclosure of the untouched payload on success (skipped past the size bound). A failed or denied call prints only its `Error` note: never input, state, result, raw or images, even when the record echoes arguments |
| TaskSteer | exactly one `Output` block with the sent guidance text — no target field, no receipt, no status, no raw. A failed or denied call prints only its `Error` note |
| ReadParentConversation | `Parent messages` only — the returned page's messages in the producer's order, each under its role label (`User` / `Main agent`) as plain text (never Markdown or HTML, so parent text cannot become markup); "More earlier matching messages are available" (`hasMore`) and "Message content was truncated" (`contentTruncated`) are separate notices and are never merged. A v2 page (`formatVersion: 2`, whole payload within the shared 128 KiB UTF-8 budget) may carry one message as a `fragment` instead of whole: the slice keeps its role label and a plain notice states its place in the message — beginning with more to follow, a continuation, or the final part — never a truncation or loss claim and never a continue control, and copy still copies exactly the slice shown. While a fragment is unfinished its `hasMore` names only the continuation, so the earlier-messages notice appears only once the fragment ends (a finished fragment with older messages remaining shows both the final-part and earlier-messages notices). A historical page without `formatVersion` keeps the legacy 50,000-character acceptance (legal CJK history over 128 KiB UTF-8 still renders) and its genuine `contentTruncated` loss notice; any other version, or a v2 page over its byte budget or with inconsistent fragment/cursor metadata, degrades untrusted like other malformed envelopes. Like `Read`, `Grep`, and `Skill`, a valid page draws no `Raw` disclosure and no `Input` fields: the messages themselves are the result, and nothing restates them at lower fidelity. An empty page states `No parent messages matched` and nothing else. A failed call shows only the envelope's own error sentence (or the row's failure note) — no error code, fields, `Raw`, or `Input` stacked beside it; the original sentence stays visible. A backgrounded envelope that fails strict validation (counter-only `details` without the message payload, an unknown role, non-string content, a count that disagrees with the list, a non-boolean flag) degrades to the ordinary generic rendering — never a fabricated role or count — with its returned text kept verbatim as unparsed diagnostic text under a heading saying it could not be read as a page, shown once and never as a trusted conversation; beyond the bound of the contract the envelope declares (the v2 byte budget, or the legacy 50,000-character cap for historical pages) that degraded text is withheld with a visible note rather than disappearing, while a legal page's messages always render in full |
| TaskWait/List/Stop roster | one table per roster group the runtime returned: `Subagents` for `delegations`, then `Stopped`, `Stop requested — still running` and `Already finished` as the runtime's own `stopped` / `stopPending` / `settled` groups. Each group keeps its heading so a worker whose cancellation was only requested never reads as stopped |
| Task counters | `Stats` — the delegate's turns, tool calls and usage, after its brief and report |
| unmapped payload | scalar entries as label/value fields; long or multi-line strings as their own labeled block; nested objects as JSON, all of it beside one explicit `Raw` disclosure of the untouched payload. The disclosure names itself in its own summary, so no second `Details` heading is drawn above it |
| list of names | a labelled value list when the entries are not paths (activated tools, task ids); a file list when they are |

- Arguments appear as an `Input` field block only when the result blocks did not
  already carry them, or for opaque tools (`use`, `fork`, `fetch`) whose
  arguments are the interesting part. The argument already shown as the row hint
  is not repeated, and a command withheld from the body never returns as one:
  a run that printed nothing opens on an empty body, not on its arguments. A
  workspace mutation whose review card owns the change prints no arguments at
  all: `path`, `tag` and `ops` are how the change was requested.
- A row that offers a disclosure has a body: a failure that recorded neither a
  result nor a reason still states the localized sentence saying so. "A run that
  printed nothing" is the one empty body a reader may open, because the empty
  terminal is itself the answer; a failed row is never published empty.
- An ordinary labeled content block exposes a compact copy action that copies
  the full payload, not the visible slice. A block owned by a dedicated card
  takes the copy controls that card offers instead: the terminal panes copy
  their own bytes and the document card copies its body. The checklist is the
  block whose copy control the section frame has dropped — its progress line
  heads it — so it carries none of its own.
- A payload with no per-tool mapping never stringifies itself at the reader: an
  unknown nested value degrades to readable text instead of throwing, and the
  untouched payload stays one `Raw` disclosure away, bounded in size rather than
  printed inline.
- A checklist never prints the arguments it was called with, and a `run` row
  never prints its command back as an argument.
- A card that names itself is not wrapped in a second, vaguer section heading:
  the loaded document keeps its own title and body section, the checklist its
  own progress line, and the raw payload its own summary. The checklist is the
  one block that takes no frame row at all: a label there would head the state
  the progress line already states, and a copy control there copied that same
  list rather than a payload behind it. The section head is drawn only where
  the block has no other name.

### 9.4 Layout

- Outer row: transparent, borderless, shadowless, approximately 24px high
- Icon: 15–16px; disclosure chevron: 12px
- Header gap: 4px; expanded tool-call details align with the row's own content
  start and do not add a second horizontal inset. The collapse rail remains
  available beside the expanded body. Thinking disclosures and subagent
  delegation cards keep their own hierarchy insets.
- Chips: monospace `--text-2xs`, `--ds-tile-deep` fill (no border, D297), error hue for exit codes
- Code, file list, match list and field blocks: `font-mono text-sm`,
  independently copyable, capped at 260px with internal scrolling
- File-list paths are block-level, start-aligned rows (same box as Grep path
  headings). A full-width `<button>` must not justify the path's characters
  across the block.
- A run row's terminal is one column at every width, decided by the row itself
  rather than by the viewport: the command pane stands alone and its output
  follows underneath, so a long command line never has to share the row with it,
  in the transcript or in the narrow work panel.
- Diff blocks reuse the review card's `.diff-line` rails
- Only expanded content receives an inset surface and subtle border

### 9.5 States

| State | Header treatment | Expanded content |
|---|---|---|
| Preparing | The call's icon and localized name breathe softly while the model writes its arguments; no summary, chips, caret, spinner, or status wording. When the arguments are complete the row waits still, still claiming no outcome | Nothing is disclosed before execution; the executing row opens its own payload |
| Running | Progressive action with readable text and a pulsing marker; a `run` row also shows its spinner and pulses the status dot beside `Working…` | Detailed opens the active multi-item group; no item payload opens itself. Compact payloads stay closed; live thinking follows its own indicator/disclosure policy |
| Success | Past-tense action + result chips; no green success badge, except a `run` row's dot and `Done` | Result blocks, then arguments if not already shown; an untouched active group closes on completion, while manual group and item choices are retained |
| Error | Past-tense action + compact danger status; details remain collapsed by default and open only on user request. A `run` row is in this state whenever its command exited nonzero, whatever the call reported (D227) | Error note first, then arguments |
| Denied | Muted `Denied` status; payload remains closed until requested | Permission result when available |

### 9.6 Interactions

- Click the row: expand/collapse only that result payload. Compact payloads start
  closed. No payload opens itself in either mode, so the row the user opens is the
  only expanded one; failed and denied rows behave the same.
- A file path that a row or its result names is a link, not decoration: clicking
  the summary path of a `Read`, `Write`, `Edit`, or `fetch` row, or a path in a
  result's file list or match groups, completes the reference through the same
  opener a chat chip uses (`pi-desktop/fs/resolveRef`) and opens where it
  resolved — a project file in the bundled `pi.file-manager` view, a
  session-scratch or attachment file in the host `file:` tab, and a `.html` /
  `.htm` page of the project's primary folder in the side browser (ADR 0262,
  ADR 0263). Such a click opens the file instead of toggling the row's
  disclosure, and a reference that matches nothing reports itself without
  opening a panel. A tool surface picks no destination of its own.
- Click the processing header: expand/collapse only that ordered activity list.
  Detailed opens the active group and closes it on settlement only if untouched;
  completed groups otherwise start closed. Compact groups start closed. Opening a
  group does not expand every item, and sibling groups remain independent.
- Click or keyboard-activate the left rule beside expanded thinking, tool details,
  delegated work, or processing steps: collapse that owning disclosure without
  changing adjacent expansion state. Item interaction also claims its containing
  group and whole process as user-owned without toggling them; automatic stream or
  completion transitions never reverse those states.
- A failed child row remains error-hued and reports its failure in the row header,
  but its payload is not auto-expanded. The containing group settles as
  `Processed for {elapsed}` with an issue count even when a later tool recovered.
  Expansion uses a short height/opacity transition and keeps collapsed content inert.
- Running updates replace the latest partial output in place. Bash's cumulative
  `details.output` partial result is rendered through the stdout channel, while
  the completed `details.stdout` value wins when both are present. Blocks are
  built on expansion only and unchanged rows are memoized, so collapsed rows do
  not parse or rerender on streaming ticks.
- Results are presented before arguments so the primary result has higher
  information priority.
- File paths and Grep hit headings open in the work panel when they resolve
  under the workspace root; paths outside it stay plain text.
- Host truncation markers remain visible and cannot be bypassed by expansion.
  Rendered lists and diffs are capped and report the hidden remainder.
- Syntax highlighting is skipped above 100 KB or 800 lines.

### 9.7 Accessibility

- `role="region"` with `aria-label="Tool call: {toolName}"`
- Status announced through localized `aria-label` text
- A preparing row is `aria-busy`, and its accessible name states the localized
  running state, so a screen reader hears progress while the row shows no
  visible state copy
- Expand/collapse: `aria-expanded` + `aria-controls`
- Expanded-content left-rule collapse controls are native buttons with a
  localized accessible name and a visible keyboard focus ring.
- Copy actions carry `aria-label="Copy {block label}"`
- Keyboard focus uses the standard inset focus ring

### 9.8 MVP constraints

- No word-level diff refinement; the Edit diff is line-based
- No cross-row activity grouping until turn boundaries are available to the
  transcript component

### 9.9 Delegation cards and the subagent dock (D201, D265, D268, D271, D302, D319, D323, ADR 0062)

Every `Task` call that starts a delegation is presented as the child's own card,
not as a compact tool row — one card per call, so a lone delegation reads the
same as a fan-out (D265). A child is named by the task it was given: the card's
headline is the call's short `description`, with the child's own status and
runtime at the right of that title. The recorded name under the title follows
one historical fallback on every surface (card, dock row, transcript header,
and `TaskSteer` badge): the name the child's own rows actually ran under
(first executed child name), then the projected facts name
(`childRunFacts.firstAgentName`), then the name the `Task` result itself
recorded (`details.agent`), and only then the requested `agent` id exactly as
dispatched. Recorded history is never renamed from the current agent
directory. The role line reads on the line under the title, in the place the
step count used to occupy. A card therefore states no model id, no reasoning
level and no step count; the child's own runtime is stated once, in its transcript tab.

While the model is still writing a `Task` call's arguments, the card is not the
child's card yet: neither the localized unnamed label nor a half-written
`description` is a name for its work. It therefore keeps its own outline,
padding, avatar box and the three copy slots its title, role and figures occupy,
and waits as one integrated skeleton — an avatar placeholder and one bar in each
of those three line slots, the third a generic line and never a metric badge,
dash or figure. Each slot takes the height of the line it stands in (that line's
`font-size × leading`), so the waiting card is the same height as the card that
replaces it whenever the real title and figures stay on one line; a narrower
column wraps the real text onto further lines the skeleton cannot predict, and
the skeleton holds its unwrapped height there. The bars carry a single subtle
highlight sweep on a 1s loop, timed linearly so the band crosses the whole bar
each cycle instead of flicking at one end. The card is disabled — there is
nothing to open yet — but keeps full opacity and the fill of the real card,
where the shared `button:disabled` dimming would halve it.
The bars are decoration and stay out of the accessibility tree; the card itself
carries the localized loading name (`chat.subagentPreparing`) and `aria-busy`,
and offers no hover copy. It carries no child state, clock, metric line, stop
handle, or status wording until the call executes, and it states no temporary
text of any kind. Once the arguments are complete the same card takes its real
title, role and state in place, and execution replaces that in place in turn.
Reduced motion keeps the identical skeleton, static.

The headline of a resumed delegation is the chain's original description: the
earliest `Task` call of the resume chain that carries one, so a later
`Task(resume …)` continuation never renames the work it continues even when it
sends a description of its own. The description is never repeated as a second
card line. A delegate whose log carries no description — an older session — is
named by its role, then by the localized unnamed label; the `task` brief is
never a title. Titles, recorded names, chain keys, and metrics resolve over
evidence equivalent to the full canonical index — never a locally
`Task`-filtered copy — so a handleless legacy error resume that still
produced child rows counts as an executed segment in the title/metrics
providers exactly as it does in the index, while a rejected resume with no
child rows extends nothing on either path; no `Task`-only pre-filter may
filter that child-parent evidence away before the chain is judged. One
chain keeps one recorded name across full and projected reads (the earliest
concrete evidence in the chain, requested id only as fallback), so its
grouping never changes between read shapes. On a bounded page, a retained
accepted `Task` row's normalized host `chainDescription` fact titles its
chain ahead of the page-local derivation (whose root may be off-page);
blank facts and stamps on rejected or duplicate-id rows reveal nothing,
and absence — an older host or another read shape — keeps the page-local
derivation exactly as before.

One card stands for the dispatch the main chat started, not for each run of the
chain. A continuation the user types in that delegation's own tab is recorded as
a `Task` row marked `source: "user"`, and the main transcript does not project
it: the row stays in the session messages for the chain, the child transcript
and persistence, and the runtime already keeps it out of the parent's model
context, but it adds no card, no activity group and no assistant turn to the
conversation. The dispatch card keeps the state and runtime its own run ended
in — a stopped dispatch still reads stopped while the chain's newest run is
live — and opening it opens the chain's newest run in the tab, so the card is
the history of the dispatch and the tab is the present of the work. A
`Task(resume …)` the parent model issued itself is a parent call and keeps its
own card; a `Task` row without a user source is never affected.

Its state and runtime are its own run's; its totals line still states the
chain's figures, because a resumed chain is one child session and the tab it
opens reports the same totals.

The card is width-aware at every panel size. Its title may occupy up to two
lines, and its progress line can wrap rather than forcing the user to resize the
divider. The complete title remains available through the card's hover title;
the card and its live activity never create horizontal overflow.

The card is not a disclosure. It has no caret, no extended body and no
`aria-expanded`: what it opens is the child's own transcript, and the brief, the
report and the child's rows live there. The card tile itself is one button —
the whole tile opens that transcript — and a running child's card carries the
compact emergency stop as a sibling of that button (never nested inside it):
stopping that one child is the user's direct action, while the parent model's
`TaskStop` remains the model-owned cancellation path. There is no stop-all.

An accepted steering message creates a new visual reply without ending the
parent runtime turn. Earlier delegation cards in that running turn keep their
live status across steering replies and compaction dividers. A new ordinary
user turn, parent settlement, or history reading ends that live projection;
terminal Task snapshots still take precedence.

The lifecycle rows (`TaskWait`/`TaskList`/`TaskStop`) stay compact tool rows —
they are not child cards and must not inflate the delegation count — but they
are presented as subagent rows rather than as generic tool calls (D269).
`TaskSteer` shares that subagent presentation with its own fixed identity
(`Task steer`) but is not a lifecycle row: it names the one live delegation it
queued a message into, never a roster rollup (ADR 0337). A targeted steer
reuses the delivered-wait header in the shared task cluster: the fixed
identity, the recorded agent as plain summary text, the target task's own
title in the right title tile, and the `Sent` state — never a generic agent
pill beside a text summary. Without a resolvable target the row keeps its
guidance-text fallback, never the routing id. A
lifecycle row is called with delegation ids, which read as bare UUIDs, so it
never summarizes from its own arguments:

```text
└─ [bot] Waited for subagents  2 subagents  explorer, fixer   Failed  [›]
   ├─ Notice
   │  ## explorer (d1) — completed …
   └─ Details
      explorer     completed · 3s · 6 turns
      fixer        failed
```

- **Its summary is the roster it reports on**, by agent name, read from
  `details.delegations[]` (`TaskWait`/`TaskList`) or `details.stopped[]`
  (`TaskStop`). That lifetime roster snapshot is read verbatim as recorded;
  the historical recorded-name fallback above never rewrites a roster row.
  A repeated agent is counted (`explorer ×2`) rather than listed twice, and
  a subagent count chip sits beside the label.
 - **A `TaskWait` that delivered results is the exception** (D268): it keeps all
   four slots — fixed identity, full roster summary, subagent chip, delivered
   outcome — and only the third changes. The subagent count chip is replaced by
   the tasks whose reports that same result body carried, named in body order:
   what a convergence call owes the reader is which work came back, not how
   many delegates were waited on. Two delegations of one agent are two tasks,
   so both titles are listed in the chip and never merged into `explorer ×2`,
   while the summary still reads the full roster (`explorer ×2`). A task the
   conversation never titled falls back to its agent name, as its card does,
   and neither a delegation id nor the task brief ever reaches the row. A
   results body that carried no settled block leaves the chip absent while the
   roster summary stays. Every other lifecycle state — a progress checkpoint, a
   neutral wakeup, an interruption, a `TaskList` or `TaskStop` check — keeps the
   roster summary and its count, because it reports on work that has delivered
   nothing yet.

 ```text
 └─ [bot] Task wait  manifestor  Reconcile child card titles   Results arrived  [›]
 ```

- **Its status badge rolls up that roster** using the same
  `chat.subagentStatus.*` vocabulary as a child card: anything still running
  keeps the row running, a `failed`/`denied` member outranks a completed
  sibling, and otherwise a non-completed member (truncated, timed out, stopped)
  is surfaced ahead of `completed`.
- **Its label names the action on subagents**, not "Delegated": only `Task`
  delegates. The row carries the `delegate` bot icon in the subagent accent so
  it scans as belonging with the card it reports on.
- **Its body is the roster as a named table**, one line per subagent with status,
  runtime and turns, led by the joined reports as a notice — never the raw
  `delegations[]` JSON. A lifecycle row has no brief of its own, so the ids it
  was called with do not reappear as an argument block.

```text
[sparkle] Processing · 40s  2 tools                                 [›]
  ┌─────────────────────────────────────────────────────────────────────┐
  │ [bot] check the store diff     Completed · 32s                      │
  │ code-reviewer                                                       │
  │ Turns 1 · Tool calls 2 · Context 16.2K · Spent 30.3K                 │
  └─────────────────────────────────────────────────────────────────────┘
```

The group around the card stays the ordinary process group: there is no main
agent node, no connector, no group-level subagent summary and no group-level
Stop all — those described a fan-out canvas, and one card per call says the same
thing without implying delegate-to-delegate edges the runtime does not have.

Clicking a card opens a dedicated `subagent` tab in the work panel — the same
tab strip that hosts Review, files, and plugin views — instead of expanding the
transcript. Re-opening the same delegation activates its tab; parallel delegates
coexist as independent tabs. The tab renders the delegation as a conversation:

```text
┌──────────────────────────────────────────────┐
│ [bot] [check the store diff] [✕]  [bot] [review the tests#2] [✕]   [+] ⤢ │
├──────────────────────────────────────────────┤
│                    ┌──────────────────────┐ │
│                    │ Review the changes   │ │
│                    │ in src/stores.       │ │
│                    └──────────────────────┘ │
│ ● Thinking …                                │
│ ● Read store.ts                             │
│ The store diff looks consistent. …          │
│                    ┌──────────────────────┐ │
│                    │ Now check the tests. │ │
│                    └──────────────────────┘ │
│ ● Edit composer.tsx                         │
├──────────────────────────────────────────────┤
│ 🤖 test-model · high                          │
└──────────────────────────────────────────────┘
```

- The tab is a message list, not a card: every `Task` call of the resume
  chain renders its `task` argument as a user row (the main transcript's user
  bubble), and the delegate's thinking, tool, and answer rows under that call
  render with the same message-list language, so a follow-up prompt reads as
  the next user turn.
- The tab's footer is the shared Composer above the compact
  model/reasoning strip (bot icon, model id, `·`, reasoning level as plain
  display — no binding picker is required or offered). Send steers a running
  child and continues a settled chain with text plus optional
  `attachments?: AgentPromptAttachment[]`; the stop slot stops the chain's
  latest running run only, alongside the parent model's own `Task`,
  `TaskSteer`, `Task(resume)`, and `TaskStop` calls. The transcript fills
  the vertical area the Composer does not take.
- Tab labels carry the task title the card states — the chain's original
  description — captured when the tab opened, with a strip-order `#n` suffix
  when the same title occurs more than once. A delegate with no description is
  labelled by its role, and a localization fallback covers one with neither.
- Tabs are never opened automatically when a delegate starts. They persist
  after the delegate settles until the user closes them and are scoped to
  their session like every other tab.
- The open tab renders the chain's own cached entry, never a re-find of the
  session's live/retained messages: the entry owns the child rows it has
  received, so a live row keeps streaming into the tab while the delegate runs
  and a main read, window replacement, reduction, restore, or paging cannot
  take those rows away. The entry, not the main viewport, is the tab's source of
  truth.
- Live rows arrive through the entry even when no read is in flight, and a live
  row after the last durable read leaves it stale: reopening is a latest read,
  so the newest page extends the window when it is adjacent and replaces it
  when it is not — never a second range merged onto the held one.
  A failed refresh keeps the loaded rows laid out in the tab, with the failure
  stated inline and a retry that repeats the same read; only a tab with nothing
  to show yet becomes a failed panel.
- The tab holds one contiguous reading window, the same thing the main
  transcript holds: a page joins it only when its physical range meets the side
  it was read for, and every page the reader read stays — there is no per-chain
  row budget, so a reader who pages to the chain's head and back to its tail
  keeps one interval rather than two disjoint ranges. Only the live tail is
  bounded on its own, at 100 rows per chain, because live rows carry no physical
  page: they never evict a page the reader is reading. When that bound drops
  rows, the window stops claiming the tail instead of drawing the remainder as
  contiguous — `hasMoreAfter` stays true and the explicit latest read refills
  it. Resource bounds apply outside the window: one session keeps its 12 most
  recently read chains, and eviction drops a whole chain.
- One read is the local selected-row page policy: a local scoped read asks for
  500 selected child rows, and the initial, latest, older and newer reads all
  use that same row policy, so a chain of a few hundred rows costs one read
  instead of one read per hundred rows. The live tail keeps its separate
  smaller cap and the per-row content limit is unchanged; the policy changes
  the request cadence, not which rows a reader can reach.
- A 500-row page does not reach the DOM as one block, and the loaded interval
  is never mounted whole: the pane keeps every loaded row and its cursors, but
  mounts only a bounded slice of them — the rows intersecting the viewport
  plus a bounded overscan (at most 128 rows, plus a turn's prompt standing
  separately where it belongs), with exact measured spacers standing in for
  the loaded rows outside the slice. Heights are measured off the mounted
  row wrappers and keyed by each row's stable identity, so they survive
  paging in both directions and a prepend shifts indices, never identities.
  The pane states this through `data-hydration-state` (`pending` only while
  the slice is still travelling to its target or a search jump is owed, then
  `ready`) with the loaded and mounted row counts beside it. Selection and
  find therefore see the mounted slice; disclosures do not, because their
  choices live in the tab's disclosure provider keyed by message id, outside
  the row components — a row expanded when it leaves the slice comes back
  expanded. A very long turn is never mounted whole to reach its opening:
  the walk back to a turn's prompt is over row keys, and the prompt mounts as
  its own row at its real position above the slice's first child. Nothing
  creates more than one bounded step of new row elements in one commit while
  travelling, and successive steps are owed to following frames — the
  window's own publishes never re-enter its reconcile for a successor step,
  so a long travel or settle cannot nest layout updates (the one exception
  is an external input change coalesced into the publish commit itself,
  which reconciles once in that commit so no frame paints indices computed
  for the previous input; a settled publish arms no successor at all) — and no gesture is exempt: the pane's first commit, a boundary
  reach at either end, a distant search hit, and a jump to latest all travel
  through the same stepped window. A reader paging upward keeps the same
  visible fragment across every step of a prepended page, and the pane does
  not ask the host for another page while its slice is still travelling: a
  top reach found there keeps the older-loading state up, continues the
  travel to the loaded rows' first row, and issues its older read only once
  the slice has settled at that edge. A later page appended below a
  historical window is the same rule mirrored: the rows the reader can see
  keep their place, and a reach at the bottom boundary grows the slice to
  the loaded rows' end before the pane reads again. A reader's own boundary
  reach ends the active search focus for that window in the same commit (a
  fresh search request re-arms it), so older paging from a searched window
  is driven by where the reader is scrolling. The older-loading state stays
  up until its page is both read and the slice has settled. A search hit is
  aligned on the commit that mounts the row it names while the travel
  continues, and a latest read or a window replacement drops the travel that
  belonged to the interval it replaced instead of mounting rows into a range
  that is no longer there. A pane with no visible box — its own layout
  collapsed, or the window it sits in hidden — keeps the rows it has already
  mounted and schedules no further step, and its state stays `pending`; the
  travel resumes from that same state, one step per frame, when the pane or
  the window becomes visible again.
- Measured commit shape, on the shipped source: the first commit mounts a
  bounded run (32 rows near the newest loaded row, or the whole list when it
  is shorter than the bound), and the steady-state DOM stays inside the bound
  however large the loaded interval grows — a 500-row page and a 3500-row
  chain alike present a viewport slice of tens of rows, with the loaded
  counts and cursors retained whole behind the spacers.
- Matched A/B on the same 1009-row synthetic chain (Electron renderer plus local
  host, one warmup and three measured runs per variant), comparing this commit
  shape with mounting the whole loaded page synchronously: first content 418 ms
  (411–418) against 522 ms (518–528); worst first-window long task 61 ms
  (53–64) against 108–117 ms; full hydration 605 ms (604–613) against 542 ms
  (534–553); chain-head travel 3931 ms (3922–3933) against 3829 ms (3790–3842)
  for the same two older reads. The bounded commit reaches content sooner and
  halves the worst initial stall, and pays for that with a later hydration
  completion and a slightly slower multi-page head journey.
- Boundary scrolling pages the window in the main transcript's direction, with
  no paging control of its own: reaching the visible top reads the page before
  the window's oldest bound (that bound is the cursor, handed back to the
  backend that stated it), and reaching the visible bottom reads the page after
  its newest bound, from the window's own physical end plus one page. A forward
  answer that cannot move the window stops that direction at that boundary
  instead of repeating the same read: nothing was fetched, so there is nothing
  to retry, and the explicit latest read — or a search focus — is what selects
  a new window. A prepend holds the fragment the reader was reading, including a
  Task brief or thinking-only row: the hook captures it before the read and
  applies the correction once the page's rows are mounted (layout phase, after
  the disclosure hold and before follow) — the scroller itself sets
  `overflow-anchor: none`, so the browser applies no anchoring compensation of
  its own on top of that hold — falling back to the content height the
  scroller gained when the browser skipped laying that fragment out, so rows
  growing above the reading line do not move the reader's place. If a tall brief
  itself remains stationary while older children mount after it, no second
  scroll event is emitted; another explicit upward wheel at the older boundary
  still requests the next page instead of waiting for the boundary latch to
  clear. The older-loading indicator's box is always mounted and anchor-excluded,
  so its visible label changes do not introduce an uncorrected layout jump.
- A delegate forward read belongs to the reader: its forward boundary holds
  only while the window has settled at the loaded rows' end and the reader reached it with their
  own scroll intent — a wheel or trackpad, a touch, a scrollbar drag, or a
  native scrolling key. This pane grows rows above a released reader, and the
  offset can land near the bottom as the slice travels — a layout clamp that
  must not read as a reach, and a
  programmatic scroll write or clamp neither reads forward nor re-pins. The end
  of a loaded range is not the chain's newest row while later pages remain: a
  reader who reaches that exact bottom continues the window forward, and a
  local pin cannot veto that read because the pin only speaks about the range
  it holds. The jump control follows its own rule and stays available whenever
  later rows exist, whatever the local pin says. Follow re-pin also requires
  the reader's own intent in this pane, so a clamp cannot re-bottom a released
  viewport or undo the alignment a search focus applied.
- A search focus and a jump to latest select a window instead of merging a
  page into the one on screen. A focused child message switches the window to
  the contiguous page around that target — a page that belongs somewhere else is
  never appended to the current or latest range — and the tab then draws only
  that range: live rows outside it are not presented as adjacent. Jumping to
  latest releases follow, reads the newest page, and scrolls to the bottom of
  that fresh window, so the control can never land on the bottom of a stale
  range; a live row the reader is already watching survives the replacement,
  confirmed by the page or keeping the place its announcement order gave it
  relative to the rows the page names. Follow is a window property
  (`hasMoreAfter === false`), so a historical range takes no live output until
  an explicit latest read reaches the tail again.
- A backend that cannot select a scope keeps its own limits. The delegation
  scope is forwarded only to the local host, so remote and native answers are
  the legacy physical transcript with the chain's rows filtered out of it and an
  opaque cursor; the tab pages older rows only with the cursor the answer
  stated and serves a forward request by reading the newest page. No physical
  cursor is derived from row counts for those backends, and the tab states no
  range it cannot page.
- The tab's scroll area is the pane's only scrollbar — the compact footer sits
  below it and never scrolls — and it reserves that trailing gutter whether or
  not the rows overflow, so opening a long command detail never narrows the
  transcript or shifts its rows sideways.
- The footer carries a text-only direct input above the static model binding
  (§9.9): sending to a running child steers it (`agentSteerSubagent`), sending
  to a settled child continues its chain (`agentContinueSubagent`). Each send
  carries a fresh idempotency id; the draft clears only if the same
  session/delegation and draft revision are still current when the send
  resolves, so switching tabs or typing newer text is never clobbered.
  Enter sends per the composer's send setting (Shift+Enter inserts a newline).
  The input renders only in a local session that may use local tools and may
  prompt/steer — remote and native-Pi sessions fail closed with no input —
  and attachments are not offered. A failed send keeps the draft and states
  the error inline.
- A delegation whose Task calls are missing renders a localized unavailable
  state. Delegation rows remain excluded from the parent turn stream and
  minimap.

- Runs are rebuilt from the message list on every render, so group memoization
  compares them by row identity and length rather than by object identity —
  otherwise a streaming delegate would freeze at its first row.
- Every `Task` call that starts a delegation becomes one full-width card rather
  than a compact tool row, a lone delegation included (D265). The card is that
  call's own row inside the ordinary activity group it belongs to: there is no
  separate subagent container, no main-agent root node and no downstream
  summary node. Nested delegation exists only through a coordinator delegate
  (Nexus, depth ≤ 2): its own `Task` calls render as cards inside its scoped
  transcript, grouped by their spawning call, so a coordinator's tab shows
  its children without a separate overview surface.
- Consecutive `Task` starts read as consecutive cards, so a fan-out is one card
  per call rather than one aggregate tile. Parent thinking, workspace tools
  (`Read`/`Grep`/`Bash`/…), delegation cards and lifecycle rows share that same
  ordered group, and the parent turn itself stays transparent while streaming —
  no whole-turn tile wrapping thinking, tools, or answer fragments (D323). A
  lifecycle row is never presented as a card.
- A delegate's terminal Task snapshot updates its card, its elapsed time and its
  open transcript immediately, even while siblings or the parent remain active. A
  completed delegate is green and stops spinning. Outcome precedence is per
  dispatch id, never per chain: an explicit recorded terminal `Task` or
  lifecycle status for that id always wins — over older lifecycle snapshots
  that still say `running` and over a stale executing frame that still names
  the id — then known executing-set membership, then the turn/snapshot
  inference. A present-but-empty executing set (`[]`) is known: it demotes a
  stale `running` snapshot to `aborted` (no stop handle, no ticking clock)
  and empties the dock, while an absent set (`undefined`) is unknown and
  preserves the snapshot/turn-inference fallback exactly. Resolution never
  crosses a resume chain: a settled historical segment keeps its outcome
  while the chain's latest segment runs, and the dock keys the chain by
  that latest segment without listing the settled predecessor as a running
  row. The same outcome survives transcript reload.
- A nested `Task` card keeps its direct parent's placement through every
  refresh: progress updates, the terminal `Task` snapshot, session switch,
  transcript reload and restart rebuild all place it under the immediate
  spawning `Task` (in that parent's scoped transcript and the dock
  hierarchy), and the main transcript never promotes it to a top-level
  card. A root-spawned direct child keeps its existing top-level placement
  unchanged. A historical row that carries no direct-parent provenance
  keeps its existing reconstructed placement; no stored transcript is
  rewritten to supply one.
  A user-continued segment's card sits under the same direct parent its
  segment record carries — the parent run running at reservation time,
  else the parent recorded on the chain's latest valid segment — and the
  displayed parent and the segment `Task` row never disagree.
- The stated runtime is the current delegation run's own clock, at every
  depth: it ticks from that run's `startedAt` while the run is live — the
  coordinator (`Nexus`) card, transcript-tab header and panel/dock row
  included — and freezes at that run's `completedAt - startedAt` when the
  run settles, so later wall-clock time, a reload, or still-active
  descendants never keep a settled run's clock ticking. A resumed segment
  is a new run with its own `startedAt` and therefore its own clock; the
  chain totals line above still aggregates its segments' figures, and a
  root-level card keeps this same own-run clock exactly as before.
- A card whose delegate is still running keeps the durable turn live, so the
  process header stays open and keeps ticking even when the parent has already
  moved on to a later segment of the same turn, and the card stays reachable. That
  elapsed time comes from the delegation's own `startedAt`/`completedAt`, not from
  the immediate `Task` tool-call duration. Leftover `running` delegates stay
  running across parent idle and end only via `TaskStop`, user Stop, disposal, or
  a terminal parent error — never via turn-end abort. `TaskStop`'s
  `details.stopped[]` is a lifecycle status source the same way `TaskWait`/
  `TaskList` `delegations[]` is, and a snapshot that still says `running` is
  presented as `stopped`. A finished session therefore never keeps a live running
  card. This is the single UI projection of the current wait; historical
  `TaskWait`/`TaskList` rows stay inspectable, and result delivery reads
  separately from progress heartbeats.
- The brief spawn window before a delegate settles is presented as a creating
  state rather than a generic running one. Because the parent `Task` returns its
  structured handle (`delegationId`, `startedAt`) only at its own `tool_end`
  (ADR 0089), a `Task` call that is `running` with no delegation payload is
  identified as still being created: the card and its tab read
  `chat.subagentCreating` (“Starting subagent…”), the status icon pulses in the
  subagent accent, and the elapsed clock ticks from the call's own `createdAt`
  instead of waiting for the handle — so the creation phase never reads as
  stalled. Once the result arrives the card transitions to the normal `running`
  presentation and continues from its real `startedAt`.
- The card states the child session's totals under its title, in the same
  localized label-and-value vocabulary the composer's dock rows use: turns,
  tool calls, context occupancy, then cumulative spend, so one report cannot
  read two ways (`Turns 4 · Tool calls 6 · Context 16.2K · Spent 30.3K`;
  轮次 / 工具调用 / 上下文 / 累计消耗 in zh-CN). Every boundary is one centred
  `·`, every figure is a label with its value formatted in the reader's locale,
  and the line carries no `ctx` abbreviation and no `~` prefix. A resume chain
  is one child session, so these are the chain's totals rather than the share of
  the invocation a card happens to represent: turns and tool calls accumulate
  over the segments that reported them, spend is its cumulative spend
  deduplicated by operation,
  and occupancy is the chain's gauge — the latest figure a segment actually
  reported, never a sum of the chain's windows and never a dash while one of
  its segments has already reported one. A resumed segment that reports no
  window of its own (the `Task(resume …)` marker, the progress snapshots before
  its reply) leaves the last known figure and that figure's own provenance
  standing; a newer reported figure replaces it, a decrease and a real `0`
  included, and only a chain no segment ever measured states `—`. The card
  reads them through the same conversation-wide chain
  aggregation its own tab header and the dock row read, so the card, the tab it
  opens and the dock cannot state the same child differently, and every card of
  one chain states the same totals while other chains are untouched. A
  single-run card states that run's figures exactly as before. The four slots
  are never conditional: every card and every dock row for the same child holds
  the same line, the card and the dock keep one line height from child to child,
  and a chain that reported nothing states the four labelled placeholders
  (`Turns — · Tool calls — · Context — · Spent —`) instead of nothing. A figure
  the runtime reported is stated, including a reported zero; a figure it never
  reported — or reported as something that is not a non-negative count — keeps
  the labelled dash instead of an invented number. Per segment, provenance falls
  back from the `Task` summary to the lifecycle roster to the latest valid child
  assistant usage, and it always describes the figure that is present: a later
  segment that reported none never relabels or erases the earlier figure it
  left standing, no figure is derived from spend, and no figure crosses from
  one chain to another. Provenance stays
  internal: the occupancy reads as one plain figure on the card, in the tab
  header and in the dock row, with no `(est.)` marker, no `≈` prefix and no
  other qualifier — a child's own usage and a `Task` snapshot that report the
  same tokens state the same visible figure.
- Outcome prefers the structured `Task` result (`completed`, `truncated`,
  `aborted`, `stopped`, `failed`) and falls back to transport state (`running`,
  `error`, `denied`, `success`).
- Cancellation is model-owned, with one emergency exception: a running
  child's task card (non-compact sibling), transcript-tab footer (compact,
  at the right end in the former composer stop slot, chain-latest id), and
  dock row (compact sibling) each offer a stop handle
  (`chat.stopSubagentNamed`) that stops exactly that child through
  `agentStopSubagents`, so a runaway child can be contained without waiting
  for the parent model. The handle renders only while that child is running
  in a local session — never for a settled or still-creating child, a remote
  session, or a native-Pi session — and there is no session-wide stop-all
  and no group-header stop (§11.3a). The user may also message a child
  directly from its tab: a running child is steered and a settled one is
  continued (§9.9), alongside the model-owned `TaskSteer` / `Task(resume)`
  paths, which are unchanged. Existing output remains readable, including
  partial output from stopped delegates.
- A card that appears while the turn is active is visible because its group is
  open; reloaded history keeps the same automatic defaults as any other group. The
  card is not a disclosure, so it has no expansion to restore, and later lifecycle
  updates never reverse a choice the user made about the group. The card is one
  native button whose accessible name is its own title, role and status; status is
  written in text and reinforced visually rather than conveyed by color alone. At
  narrow chat widths the title, role and progress line wrap instead of introducing
  horizontal overflow.

### 9.10 A run row's head states its command and its status (D226)

A `run` row is the one row whose primary argument is the whole point of the
call. Its head prints that command as its hint and states the invocation status;
the body is the terminal the command ran in, with the command and its output as
labelled panes. The head carries no copy control.

```text
└─ [terminal] Bash  pnpm test  exit 1   • Done  [›]
   desktop test 648 tests
   1 failing: run head keeps its caret
```

- **The head owns the summary and the whole command.** The body repeats
  the command only inside the terminal's own `Command` pane, which highlights it
  and copies it byte for byte; the head's hint is the model's `description` when
  it wrote one. A PermissionCard has no head of its own, so its terminal pane is
  the only place the command appears.
- **Copy lives in the body, not beside the chevron.** The collapsed head offers
  no copy control: the command and every output channel are copied from their
  own labelled panes, each yielding its bytes as they were written, including
  newlines the one-line head hint had to squeeze out (D226 follow-up).
- **The body is a terminal** (D226 follow-up, D227). `Command`, `Output` and
  `Errors` are labelled panes with their own copy controls in one column at
  every width — the command first, its output beneath it (§9.4) — so a long
  command line never shares a row with what it printed. Each output pane keeps the
  exact bytes the command wrote — whitespace included — and paints ANSI SGR
  colour by parsing it into styled spans, never by handing the escape sequence to
  the DOM; every other control sequence is dropped, so a progress spinner cannot
  repaint the transcript. An empty channel is omitted instead of rendered as an
  empty pane. The 260px height cap and its scroll stay: a long build must not
  bury the transcript, and a running command's newest line stays in view.
- **Streaming keeps one stdout channel.** While Bash is running, the renderer
  accepts the runtime's cumulative `details.output` partial result and presents
  it as stdout. The completed `details.stdout` value takes precedence when both
  fields are present, so the final result cannot regress to an older progress
  snapshot.
- **The outcome is the invocation's, derived from the result payload** (D227
  follow-up). A numeric Bash `exitCode` means the shell returned normally,
  including a non-zero one: the row reads `Done` and the code appears in its own
  chip. `Failed` means an explicit invocation error, a denial, or no numeric exit
  code at all. The host keeps `toolStatus: error` for agent control flow; the row
  derives the completed invocation status it prints.
- **The outcome is stated, success included**: a toned dot plus `Done`,
  `Failed`, `Denied`, or `Working…`. A `run` row shows no spinner; the running
  dot pulses instead, and holds still under `prefers-reduced-motion`. The label
  carries the meaning, so the dot's hue is never the only signal.
- The status label is always visible — it is the outcome, not an affordance — and
  it is the only part of the head that changes with the call's lifecycle; the
  icon and name never do.
- The head is a flex row of three controls, so the hover fill belongs to the
  head rather than to the disclosure button inside it; a row that cannot expand
  takes no fill at all.
- The chevron is a pointer target beside the copy control and stays out of the
  reading order, because the head itself is already the keyboard disclosure. The
  visible status label doubles as the row's live region, so the outcome is
  announced once rather than twice.

---

## 10. PermissionCard

### 10.1 Purpose

Inline transcript card requesting user approval for a high-risk tool call. See
[03-permission-ux.md](03-permission-ux.md) for full policy.

### 10.2 Anatomy (inline card)

```text
+----------------------------------------------+
| ⚠ Permission Required                        |
| Tool: Write · Risk: high                     |
| Reason: Agent wants to modify a file         |
| ───────────────────────────                  |
| Args preview (redacted)                      |
| Workspace: /Users/dev/project                |
| ───────────────────────────                  |
| [Allow once] [Allow for session] [Deny]      |
+----------------------------------------------+
```

The redacted args preview uses the ToolCallRow block presentation (§9.3): a
command reads as shell, file content as code, everything else as label/value
fields. It is never a JSON dump.

### 10.3 Session scope

- The card renders after the originating session's latest activity group.
- Only the active session's pending request is mounted. Background requests
  stay in session-keyed renderer state without inserting content into the
  visible transcript or covering another destination.
- Different sessions may each hold one pending request. Resolution, cancellation,
  abort, tool completion, and session deletion clear only the matching
  request.
- A pending request remains visible when the user switches away and back; it
  has no countdown or expiry timestamp.

### 10.4 States

| State | Appearance | Actions |
|---|---|---|
| Pending | warning accent | Allow once / Allow session / Deny buttons active |
| Resolving | pending appearance retained | All three buttons disabled until the request settles |
| Allowed once | success border, "Allowed (once)" label | No actions |
| Allowed session | success border, "Allowed (session)" label | No actions |
| Denied | error border, "Denied" label | No actions |

### 10.5 Interactions

- Buttons: primary (Allow once), secondary (Allow session), danger (Deny)
- No countdown is shown; the card remains pending until an explicit decision or
  cancellation.
- The first action locks all buttons. Resolution errors use an error toast;
  successful or failed completion returns focus to the current composer.
- The originating session's composer cannot send during pending permission,
  while text remains editable (per [03-permission-ux.md](03-permission-ux.md) §7)
- Abort cancels pending permission

### 10.6 Accessibility

- `role="region"` with a localized accessible name; the static title supplies
  the polite live announcement without a per-second timer
- Buttons clearly labeled and reachable in normal transcript tab order; the
  card never traps or forcibly moves focus
- Countdown announced periodically (every 30s) or on request

### 10.7 MVP constraints

- Inline card only; no modal or backdrop fallback
- No "allow always" option (per [03-permission-ux.md](03-permission-ux.md))
- No risk-level customization

---

## 10A. ContractApprovalCard (Plan / Goal) *(historical — removed by D670 / ADR 0343; no approval card exists; section preserved as record)*

### 10A.1 Purpose

Inline approval surface for the exact Markdown bytes submitted by the same pi
Agent and preserved in a new immutable `.pi/<kind>/*.md` artifact. It is distinct
from `PermissionCard`: it approves a Plan or Goal → Agent transition and an explicit
execution permission mode, not an individual tool call.

### 10A.2 Content

The card renders the structured title and an opener for the exact
`.pi/<kind>/*.md` path; the opener prefers the bundled file view and falls back
to the host file tab when that view is not launchable (D452). Opening the
artifact reads the host-written file; renderer edits do not change the approved
bytes. The submitted question/description, status, validity/deadline, inline
Markdown, SHA-256, byte size, and revision/feedback controls are not rendered
card content.

Because the bundled file view can edit and save the file it opened (ADR 0241),
an artifact changed before Approve no longer matches the recorded hash: the host
fails that approval closed with `PLAN_ARTIFACT_HASH_MISMATCH` until the proposal
is rejected and resubmitted.

### 10A.3 Actions and states

| State | Actions | Contract |
|---|---|---|
| Pending | Approve, Reject | request is live and proposal/session/turn/tool-call/version scoped |
| Resolving | all actions disabled | retain the proposal until host result |
| Approved | no actions | same Agent continues in Agent with selected permission mode |
| Queued / Running | no actions | approved execution is active and tied to the same approval row |
| Rejected | no actions | run stops and session remains in its contract mode |
| Expired / Interrupted | no actions | failed closed; a new contract must be submitted unless approval already committed, in which case session remains Agent |

Approve opens the explicit Ask / Accept edits / Auto choice with the last selected
mode remembered on this device. Reject carries no permission mode. The renderer keeps the latest proposal/execution snapshot per
session only for the current renderer lifetime from live Host events, while only
a pending snapshot has actions or gates the Composer. Renderer reload calls
`plans.pending` and restores a still-pending row with its original deadline while
the host remains alive. It does not rehydrate rejected, expired,
approved/completed, or interrupted terminal cards; a terminal card may remain
visible and non-actionable only until reload. Startup recovery interrupts
pending/queued/running fields before serving RPC, restores no actionable stale
approval, and never replays execution. Pending unapproved work remains Plan and
already-approved interrupted execution remains Agent; the UI is not required to
present the interrupted terminal snapshot after restart.

### 10A.4 Accessibility

- The card is a session-scoped `region` with a localized plan title.
- Approval, reject, and abort controls have explicit labels and
  keyboard focus.
- The selected permission mode exposes radio semantics and its Plan/Goal Bash
  consequence is available in the accessible description.
- Resolution does not navigate to another session or take focus from a
  different session.

---

## 11. Composer

### 11.1 Purpose

Input area at the bottom of MainChat for composing and sending prompts. Supports
multi-line input, mode/permission context, abort, and a combined model ×
reasoning-level control.

### 11.2 Anatomy

```text
+----------------------------------------------------------+
| [primary Agent] [permission mode]     | [ring %] [model · reasoning ▾] |
| queued messages (optional; one row per item) | [⏹ Stop / → Send] (one submit slot) |
| textarea (auto-growing, 1 line → max 7)                         |
| placeholder: welcome → command/file hint → keyboard hint        |
| (advances only on page/session changes; native value stays accessible) |
+----------------------------------------------------------+
```

### 11.3 Layout

- Height: compact one-line shell by default; textarea auto-grows through seven
  visible lines, then the textarea scrolls internally
- Workspace context: no project, Local, or branch rail is rendered or
  reserved above the shell in either home or thread-docked mode (D095)
- Background: one solid semantic composer surface; no internal gradient,
  background image, or decorative wash
- Elevation: 20px radius with the restrained soft shadow alone; the hairline
  stroke was removed in D297;
  the docked transcript fade is outside the composer shell
- The solid/near-opaque surface uses no `backdrop-filter`; focus-within adds a
  1px lift and token shadow without forcing transcript repaint through a blur
  layer.
- Border: border-default top
- Padding: px-4 py-3 inner textarea
- Font: text-sm for the primary-Agent picker; the pick changes persona only,
  not the typography or the harness
- The primary-Agent trigger keeps the ordinary `mode-chip` footprint in the
  toolbar row, sized by its content (icon, one display-name label, chevron).
  Its label is single-line and ellipsized, so a long or Chinese display name
  shortens inside the chip instead of widening the toolbar; the responsive
  rules below move the chip with the rest of the controls. Changing the pick
  cross-fades the icon and label in place and applies to the next turn;
  the picker stays usable during a run (the change is staged, not live) and
  is blocked only when the session itself cannot configure its model.
- The picker resolves the catalog on mount, on project change, on an id
  change, and when the host publishes a primary-Agent catalog change, so the
  chip paints the definition's display name before the menu is ever opened.
  Opening re-reads the list in place: the already-resolved label stays on the
  chip while the reply is pending, and a reply that belongs to an earlier
  project, earlier id, or a disposed picker is discarded instead of repainting
  the list or the label.
- The menu is a portaled fixed layer `min(300px, 100vw - 24px)` wide,
  `min(520px, 100vh - 92px)` tall, opening above the trigger and following it
  when the composer row moves. One option list bounded to 280px is the only
  scroll container; the management footer stays outside it. Each row keeps the
  name on one ellipsized line, the description on at most two, a scope badge,
  and one fixed trailing selection slot. A trigger click or `Escape` closes the
  menu and returns focus to the trigger, and the footer's manage action opens
  the Agent settings destination.
- The permission chip remains visible for a stable toolbar rhythm and always
  opens the effective selectable permission. There is no separate place for
  choosing execution policy anymore: the removed Goal approval card is
  history (D670 / ADR 0343).
  The permission menu stays 120px wide; its Chinese Composer short label for
  Accept edits is `允许编辑` / `允許編輯` so the option remains single-line
  beside its selection indicator. A permission pick made while a run is
  active does not change the current run: the chip shows the picked mode
  with a visible "Next turn" badge, and its accessible label states that
  the change applies next turn while the current run keeps its current
  permission level. The badge clears only after the staged pick is flushed
  at idle; a failed flush leaves it staged and marked. A staged
  model-only change never carries the permission badge.
- The right toolbar owns the remaining-capacity context inspector (when the
  newest assistant turn has usage) immediately left of one combined model ×
  reasoning-level chip. Explicitly installed plugins may add user-invoked
  Composer text actions after it; there is no built-in prompt-enhancement
  action. The single Stop/Send submit slot follows plugin actions (D347). The inspector trigger shows the ring
  and percentage only. The chip shows Bot, the current model name, and the
  current canonical reasoning level value separated by `·`; `off` omits the
  level text. The canonical value is rendered as-is (`low`, `high`, `xhigh`,
  or `max`) and is not localized. A contributed text action uses its plugin
  title and shows a spinner while its callback runs. The callback receives only
  the draft and optional model key; the host strips and restores inline file
  reference tokens, including pasted image chips, around the transform.
- MainPane and the chat surface keep a 450px hard minimum. The composer toolbar
  shares one row while it fits; when the composer's own container is 560px wide
  or narrower the toolbar takes a second row instead of squeezing or hiding a
  control, and the action cluster then owns the row it lands on. The mode and
  permission labels stay single-line inside their chips, only the model name
  ellipsizes, and at the 450px floor the context inspector drops its percentage
  while keeping its ring and hit target; plugin action loading states remain
  icon-only. The trigger's menu and accessible name retain the complete
  model/reasoning selection, and no control leaves the toolbar at any width.
  Home and thread-docked composers use the same responsive rules.
- The model half of that chip is display-only shortening. A binding with no
  alias paints the model name without the wire id's routing namespace
  (`opencode-go/deepseek-v4.1-flash` reads `deepseek-v4.1-flash`), an alias is
  the user's own name and is painted exactly as written, and the complete ids
  stay in the trigger's tooltip and accessible name. Nothing here changes the id
  that reaches the runtime.
- The combined chip opens one anchored menu above itself. The menu starts with
  only Model and Reasoning level entries, each showing its current value and a
  chevron. Selecting an entry replaces the menu contents in place with a back
  row and its submenu; selecting a model or level returns to the two-entry root
  without closing the popover. The menu is `min(300px, 100vw - 24px)`, uses the
  large radius/dialog shadow tokens, and enters with a short upward fade.
- The Model submenu establishes a clear provider → model hierarchy: sticky
  provider headings use the stronger `--text-md` section treatment, while
  indented model options use normal-weight `--text-sm` text. In zh-CN, provider
  headings remove uppercase transformation and wide tracking so localized labels
  remain readable.
- Width: Home and thread-docked composers share one `24px` horizontal gutter
  and a `768px` maximum content envelope. The left-edge conversation minimap
  is absolutely positioned outside that envelope, so its appearance or
  disappearance never changes the composer shell width.
- Visual parity: Home and thread-docked composers use the same
  `.composer-shell`, `.composer-input-wrap`, `.composer-input`, and
  `.composer-toolbar` spacing, minimum heights, theme surfaces, and controls.
  Only the parent placement and the localized placeholder copy differ between
  the empty home and a recorded conversation. In a recorded conversation,
  `.composer-dock-docked` paints no backing of its own: `.thread-scroll` masks
  its own content out across the trailing reserve the transcript holds below
  the Composer's measured height, so rows fade at the Composer boundary instead
  of remaining visible beneath the floating shell or through its rounded outer
  corners, and the conversation pane's own surface stays visible behind the
  dock (issue #728, D624).
- Empty draft height: `.composer-input` uses `min-height: 3lh`, so an idle
  composer shows three lines of input before it grows with the draft.
- Scroll stability: The thread scrollport reserves one stable trailing gutter,
  so the transcript does not shift when overflow appears while the minimap
  does not create a matching blank strip on the left.
- Bottom-anchored: fixed at bottom of MainChat area
- Placeholder guidance: home uses `chat.placeholderHome`,
  `chat.placeholderHomeHint`, and `chat.placeholderShortcut`; a session
  composer uses `chat.placeholder`, `chat.placeholderHint`, and the same
  shortcut hint. The selected copy stays stable while the page/session context
  is unchanged. Switching home/session views or active conversations advances
  to the next hint; there is no timer tied to focus, draft, or IME state. The
  visible copy is a keyed opacity fade while the native `placeholder` value
  remains in the textarea for assistive technology.
- Queue rows: while a session is running, each accepted prompt is held in a
  renderer-owned FIFO list above the shell. Rows show the visible prompt (or
  file-reference names), expose independent Remove and Send now actions, and
  increase the dock height measured by `--composer-dock-height`.

### 11.3a Session SubagentDock

- The Composer stack places the session-wide subagent dock above the inline
  approval surfaces *(historical reference: the removed Plan/Goal approval surfaces)* while the active session has at least one running child
  agent. Its list is the transcript's own live set — the same projection and
  liveness trace the transcript renders — so the dock appears and disappears on
  the same evidence, covers every active child of the current session across
  earlier turns and dispatches, shows a resumed chain once and as its latest run,
  keeps the chain's original task title, and never shows settled, stale or
  restart-leftover rows — with one exception: a settled ancestor (for example
  a finished Nexus coordinator) stays as a context row while any of its
  descendants is still active, so the running leaf keeps its ancestry.
  With no running child the dock renders nothing and reserves no layout space.
- The collapsed header states the active count and the current title inside one
  disclosure, so it is keyboard-operable and never takes focus on updates. The
  disclosure owns the dock's whole header: nothing else may toggle it. Expansion
  is per session and in renderer memory only — it survives live updates and a
  switch back to that session, and it is never persisted to the host.
- The disclosure owns the dock's whole header and the header carries no
  session-wide stop (there is no stop-all anywhere): each running child's own
  row carries that child's compact emergency stop as a sibling of its open
  action, and the parent model's `TaskStop` remains the model-owned path.
- Multi-level delegation renders as a hierarchy in this same dock — there is
  no separate overview. Rows indent by depth (root coordinator 0, its leaf
  coordinators 1, their leaves 2).
  Row order is one continuous tree derived once from each row's own parent
  chain — never a second tree built for display: a parent is immediately
  followed by its whole subtree, and roots and siblings keep their relative
  launch order, so a coordinator's children launched after unrelated direct
  delegations still expand directly under the coordinator instead of below
  them. A row whose parent is not retained (missing, or a settled ancestor
  with no active descendant) stands as its own root, and a parent cycle
  still terminates with every row rendered exactly once, swallowing
  nothing. Ordering changes only the sequence: the summary count, the
  branch figures, and each row's open/stop target come from that same
  chain and are unaffected. The collapsed summary counts **active**
  rows only, so a retained settled ancestor never inflates the count. An
  ancestor row states its settled outcome (or the waiting-on-subagents label
  when unsettled) with its duration frozen at settlement for that
  ancestor's own run (`completedAt - startedAt`), plus an
  "N running below" figure while descendants run; a branch toggle collapses
  that ancestor's subtree without removing the ancestor row itself. The stop
  sibling renders only on active rows. Clicking any row — ancestor or leaf —
  opens that delegation's existing tab; no tabs open automatically.
- The header is its own surface. The expanded rows begin below a deliberate gap,
  so the header's hover fill never touches the first row's tile and their hover
  states always read as two blocks; the list keeps the same inset at its sides
  and bottom, and the gap lives inside the collapse layer so the closed dock is
  still exactly its header's height.
- Expansion switches the dock's height in one step between its collapsed
  (header-only) and expanded final heights; neither the height nor the
  content's position is animated, because the composer publishes the dock
  height from a ResizeObserver and per-frame geometry changes would
  republish it on every frame. The only transition feedback is a short
  opacity fade-in on expansion, which changes no box. While collapsed the
  content is hidden (`visibility: hidden`, `pointer-events: none`), not
  merely transparent, so its rows are unreachable by keyboard and pointer
  and never intercept clicks meant for the surface below; reduced motion
  removes the fade as well.
- The expanded dock lists one row per running child in one scrollport inside its
  own box, keyboard reachable only while the disclosure is open, so a fan-out
  wider than the box never truncates. A row reads the task title, the role
  running it, the child's own localized label-and-value metrics line — turns,
  tool calls, context occupancy, then cumulative spend, the same figures in the
  same order with the same centred `·` separators the transcript card uses
  (§9.9) — its status with its live duration. The row carries that child's
  compact emergency-stop sibling, stopping exactly that one running child;
  the parent model's `TaskStop` remains the model-owned cancellation path.
  The row holds the same four slots the card holds — turns, tool calls, context
  occupancy, cumulative spend — so a row never changes height or shape as its
  child reports, and the card above for the same child reads the same line. A
  figure the child reported is stated, including a reported zero; a figure it
  never reported — or reported as something that is not a non-negative count —
  keeps the labelled dash the transcript tab uses, never an invented zero. Which
  source supplied the occupancy is internal provenance rather than row copy: the
  row states the plain figure with no `(est.)` marker, and the card above for the
  same child states the same one.
- The row body is itself the open action: the whole row is one native button, so
  a click anywhere on it — or Enter or Space — opens that child's chain tab in
  the work panel (§9.9). The stop handle is a sibling of this button, never
  nested inside it, so stopping the child never opens it (and conversely). Hovering that open action — or reaching it
  with the keyboard — paints the row's own surface across its whole box while
  the button inside stays transparent, so a row never reads as a button nested
  inside a button. Before the Task handle lands there is no delegation id, so
  the row is not yet actionable, and opening needs the same local-tools
  capability the transcript's own card requires.
- A child whose description cannot be resolved falls back to its role and then to
  the localized unnamed label. The dock reads the conversation the transcript
  holds, so it never promises a title that is not in the loaded window.
- A leaf tab opened from a nested row shows a minimal ancestry path
  (Main / Nexus / leaf) above its transcript when every link resolves, and
  the coordinator's own tab lists its `Task` children as cards in its scoped
  transcript.
- Persona scope for the hierarchy: no `main` primary persona ships as a
  builtin — the only builtin primary Agent is `default`. When the user
  defines their own personas, a root persona may own global judgment and
  delegate to a user-defined delegating subagent (for example their own
  `nexus`) for multi-part work needing local judgment, or directly to a leaf
  for ordinary single tasks; the delegating subagent owns local coordination
  of its branch; leaves execute. A user-defined `main` document loads and
  resolves like any other global/project persona alongside the builtin
  `default`; selecting any persona never rewrites a user's own documents and
  never changes an existing session's persona.
- Scenario (nested dock → tab → direct input): with a settled Nexus and a
  running leaf, the dock summary reads one running; expanding shows the
  Nexus ancestor row (Completed, "1 running below") indented above the leaf;
  collapsing the branch leaves only the ancestor.
  When direct delegations were launched between a coordinator and its
  children, the expanded order is still one continuous tree — coordinator,
  its children, then the remaining roots in launch order — and folding the
  branch hides exactly that subtree while the coordinator keeps its
  running-below count. Clicking the leaf opens
  its tab; typing and pressing Enter steers the running leaf and clears the
  draft. From the settled leaf's tab the same input continues its chain.
  Editing the draft while a send is in flight keeps the newer text. A
  remote session's tab shows no input.
- The host-owned session checklist has no Composer surface of its own: it is read
  in the `TodoWrite` row that wrote it (§9.2), and no persistent bottom checklist
  is rendered. The renderer still keeps the committed snapshot by session id (a
  stale `todos.changed` cannot replace a newer one), and no surface reads that
  store back.

### 11.4 States

| State | Appearance | Actions |
|---|---|---|
| Idle (no model) | textarea active, send button disabled + tooltip "Configure a model first" | Agent link remains available in model menu |
| Idle (ready) | textarea active; Send requires draft content | Send active when content exists |
| Home/new-session initialization | textarea and mode/model × reasoning/permission triggers remain available while the durable empty session is loading; the session row is already present and the first configuration selection applies to that session | Configure the session, then send |
| New session (reasoning model) | Combined model × reasoning chip shows the model and the level the user last chose for it, else its binding default thinking level; an unmatched model starts at its remembered level, else at Off, while keeping the manual ladder available | User may select any level enabled in the model binding, or any canonical level for an unmatched model |
| New session / switch while another session is running | textarea active, send button enabled for the destination session's own run state | Send active, Stop hidden unless the destination session itself is running with an empty draft |
| Running | textarea and mode/model × reasoning/permission controls remain editable for the next turn; the single submit slot shows Stop only with an empty draft | Send queues text or attachments; Stop when both are empty |
| Context checkpoint | Same as Running until durable checkpoint completion; intermediate `turn_end` does not reactivate controls. A retained-tail fallback remains Running and shows a warning toast | Same single-slot Stop/Send behavior as Running |
| Permission pending | textarea disabled (per [03-permission-ux.md](03-permission-ux.md) §7) | Send disabled; Stop remains active whenever the running empty-draft condition is met |
| Plan / Goal / planning *(historical — removed)* | textarea active while idle; contract badge and permission chip visible; mode chip pulses while the live turn projects `planning` | inspect, send, or submit a contract |
| Plan / Goal / awaiting approval *(historical — removed)* | approval surface shows only the title and artifact opener for the exact `.pi/<kind>/*.md` approval; draft is preserved read-only and composer controls remain blocked for that session | approve or reject |
| Plan / queued or running *(historical — removed)* | Agent badge remains selected; queue/running state is visible; draft and next-turn controls remain editable | Stop; Send queues the next prompt; no replay control |
| Plan / Goal / planning after rejected, expired, or interrupted proposal *(historical — removed)* | contract chip remains visible and editable | send a later prompt; submit a new contract; no execution action |
| No workspace | textarea active, warning banner "No project — tools limited" | Send enabled |

### 11.5 Interactions

- Enter: send message when Enter-to-send is on; insert a newline when it is off
- Native file-system drop: while a file or folder is dragged over the Composer
  shell, prevent the browser default and show an accent outline without
  changing layout. Regular files are saved through the existing bounded
  session-scratch paste flow and appear as removable leaf-name chips in drop
  order. Folders are not traversed or copied; insert the complete native path
  at the caret as the literal `@<path>/` directory form. Mixed drops preserve
  item order and restore focus/caret after file materialization.
- Send clears the box before the host round trip (D287): the draft leaves the
  textarea in the frame Enter is pressed, so a slow host cannot make a send look
  ignored or let a second Enter queue the same prompt twice. If the store
  rejects the send, the draft (text and file references) returns to the box
  with the caret at its end, unless the user has typed something new, which
  wins; a rejected send for a session the user has since left restores into that
  session's draft slot. The send reads the textarea's live value. A send refused
  because the model is not configured or a paste is still saving shows a toast
  instead of doing nothing.
- The sent prompt is in the transcript in that same frame (D288): the renderer
  inserts the user row under an id it minted and the host echoes the durable
  row under the same id, replacing it in place. File references show under
  their source paths until the echo brings the session-scoped refs; a slash
  prompt shows its typed form until the echo brings the expanded body and
  command chip. A send that never reaches the host withdraws the row again.
  Revalidation and older-page prepends are idempotent by message id. If the
  renderer missed the persistence acknowledgement, re-entry may collapse only
  an exact, attachment-free optimistic prompt with a nearby durable echo; an
  older identical prompt cannot hide a newly sent row.
- Shift+Enter: newline in textarea. Cmd/Ctrl+Enter sends when Enter-to-send is off. IME composition and an open autocomplete menu still take precedence over send.
- Placeholder guidance: the initially rendered context starts on its welcome copy and remains
  unchanged while the page/session context, draft, focus, and IME state change.
  Switching between home/session views or active conversations advances to the
  next localized command/file or keyboard hint with an opacity fade; there is no
  timer, and clearing or sending a draft never changes the guidance.
- Escape: when textarea focused, clears input or blurs (not abort)
- Send while running: `AppSettings.sendWhileRunningMode` decides what an
  ordinary send does while the target session already has a running turn.
  Unset or `immediate` (the default) steers that turn — the prompt joins the
  run already in flight instead of opening a second one. `queue` is the opt-in
  that keeps the waiting behavior: the current draft clears and one FIFO row is
  appended to the active session's Host-owned queue when the draft has content,
  and the row is sent as a new normal prompt only after the current run reaches
  `agent_end`; a different session's queue is not affected by switching
  sessions. When steering cannot apply — no running turn, no turn id reported
  yet, or a session whose capability model forbids steering — an ordinary send
  falls back to the queue instead of dropping the message. A Host
  `TURN_NOT_FOUND` refusal, raised before the turn accepts anything, takes the
  same fallback. A pending plan decision is not a fallback: it blocks the send
  and keeps the draft. Any other steering failure leaves the outcome unknown,
  reports it, and keeps the draft, because retrying as a queued prompt could
  deliver a message the turn already accepted. The explicit steering shortcut
  never queues: it reports `chat.steeringUnavailable` or the Host's failure,
  and keeps the draft. Running with an empty draft changes this same submit slot
  to Stop. Clear the draft to expose the immediate-stop action.
- Queued row: the text, then move up, move down, Send now, edit, and remove.
  Move up/down swaps the row with its adjacent waiting neighbour and mirrors the
  Host's durable `position`; at the waiting-block boundary it is a no-op and
  never crosses into the promoted block. Edit removes the row and returns its
  captured draft — text plus inline file-reference chips — to the composer;
  after an app restart, when that in-memory draft is unavailable, restore the
  Host-stored content and image/file attachments without rewriting the content;
  while the input is non-empty (or holds attachments) the action is refused with
  a toast and nothing changes. Remove drops the row after Host acknowledgement.
- Send now: promotes the row to the end of the session's priority block, so a
  second Send now leaves behind the first instead of replacing it at the head.
  The Host delivers promoted input into the current turn through steering;
  it does not request `agent/stop`. `TaskWait` yields without canceling delegates.
  Refused input or an input with a different effective permission mode retains
  its durable queue entry until the next turn. When idle it starts immediately.
- A pending queue row is locked until Host admission returns its durable id: move
  up/down, Send now, edit, and remove are disabled. All five tooltips explain
  that it is saving; Send now also displays the localized Saving label. Direct edit/remove actions leave the pending row and draft
  unchanged; after admission, ordinary waiting-row actions become available.
- A promoted row fixes order: move up/down and edit are disabled with
  their tooltip and `aria-disabled` state intact, and the Send now button reads
  Waiting to send (`chat.sendNowPending`). Remove remains
  available until delivery and waits for Host acknowledgement. If delivery
  already started, show a conflict message directing the user to Stop.
  The row carries a distinct
  promoted surface so it is not mistaken for another waiting row.
- Stop: the single submit slot is shown only while a turn is running and the
  draft is empty. It stops the running turn and cancels pending permission.
  Before any
  assistant text, thinking, or tool row begins, it also removes the just-sent
  user row and restores the pre-serialization composer draft. Ordinary text
  returns to the textarea and file references return as leaf-name chips; their
  canonical paths never become textarea text. After a reply begins, Abort keeps
  the partial transcript and restores no draft.
- Stop never clears queued prompts. Removing a row is explicit; the queue itself
  is Host-owned and durable (D386 / ADR 0213, ADR 0265), so a restart restores it
  in delivery order, held until the desktop attaches as the owner.
- `turn_end` is not an idle signal. Send and host persistence remain blocked
  through subsequent tool turns and blocking automatic checkpoint generation
  until `agent_end` or `error`; the draft and runtime selectors stay editable
  and hold the latest next-turn choice. A manual-only checkpoint becomes idle
  on its matching `compaction_end`.
- Auto-grow: textarea measures wrapped visual lines, starts at one visible
  line, expands through seven lines, then scrolls internally; deleting content
  shrinks it back to one line. Past the ceiling, a line added by Enter or
  Shift+Enter scrolls the textarea's own overflow so the new line, and the
  character typed on it, are inside the visible box in the same frame — without
  waiting for the next keystroke and without scrolling backwards.
- Resize writes are idempotent (D264): an unchanged height performs no DOM
  write, so `--composer-dock-height` is not republished and the document's
  style is not invalidated while typing inside one row. The `height: auto`
  measurement probe is taken only when the box may need to shrink.
- Draft text and file-reference chips are retained in renderer memory per
  session (D301). The cache is module-scoped, not instance state, so a remount
  — empty-home ↔ docked, chat ↔ Settings/Plugins/other pages, or the window
  hiding and showing — restores the same slot. Switching sessions saves the
  source draft and restores the target draft. Restoring a composer in the same
  workspace must retain relative `@` file references as well as absolute scratch
  attachments; workspace-reference cleanup runs only when the workspace changes.
  An uncached target and every newly created session start empty. A pending paste
  retains the source draft's existing file references even if saving finishes
  after a session switch. The no-active-session home composer has
  its own slot. A successful send clears only the submitting session's slot,
  including when navigation occurs while the request is in flight, and
  deleting a session drops its slot. If the contenteditable DOM is wiped while
  the window is in the background, the next focus or visibility restore paints
  the cached value back.
- Text correction off (D145): composer textarea sets `spellCheck={false}`,
  `autoCorrect="off"`, and `autoCapitalize="off"` so browser/OS spelling and
  autocorrect never rewrite coding prompts
- Runtime chips keep descenders fully visible (D150): the model × reasoning,
  permission, and mode triggers in the Composer use compact line-height rather
  than `leading-none` under overflow. The Composer model label ellipsizes long
  IDs.
- Mode, provider/model, thinking, and permission changes update the active
  session immediately while idle. During a turn, the renderer applies the
  latest selection optimistically as a next-turn choice and persists it only
  after `agent_end` or `error`; the host never mutates the running turn's pinned
  configuration. An optimistic model or thinking pin must not keep capability
  fields computed for an unpinned or previous model. The Composer falls back to
  the selected model's catalog/binding levels whenever the session snapshot has
  no usable thinking menu (`supportsReasoning: false`, a missing level list, or
  an empty list), so changing a level during a turn cannot collapse the submenu
  to Off-only. A running turn still disables these controls; there is no
  pending-approval gate anymore. The Composer-left primary-Agent picker is
  the sole Agent control and opens the catalog (builtin `default` plus
  user-owned personas); the Composer-right model × reasoning chip owns both
  selections. Palette and Composer slash commands use the same active-session
  configuration path.
- New Task reveals the empty home on the first frame, so the previous
  conversation does not linger while the durable row is created. The home
  composer may briefly have no `activeSessionId` during that create. Its idle
  primary-Agent, model × reasoning, and permission triggers remain enabled; once
  selected, the configuration applies directly to that session. A new task
  appears in the sidebar from the `session.create` summary before it carries
  input, and a running turn still gates those controls.
- App launch restores the last selected available project, then the last
  selected existing ordinary session that belongs to it, loading that
  transcript without replaying prompts or resuming agent execution. Legacy
  pending Plan/Goal rows resolve to the ordinary agent at migration time, so
  no pending contract keeps startup priority anymore; a session without a
  project path is restored when the host restored no workspace. Explicitly
  clearing the project, or closing or deleting the remembered session, clears
  that preference; missing projects and stale or archived selections fall
  back to the available workspace or the empty home.
- While the home composer has no active session, its Thinking trigger resolves
  capabilities from the exact model selected in the model menu (using the
  cached catalog record), not from that provider's default model. Selecting a
  model therefore updates the draft Composer's available levels and the level it
  starts at — the level the user remembers for that model when one exists, else
  the binding default — immediately; the persisted session keeps the same
  exact-model capability after materialization.
- A new session whose inherited catalog-matched model supports reasoning starts
  with Thinking enabled at the level the user last chose for that model, else at
  that model's stored default thinking level, clamped onto the enabled set. When
  neither exists, it falls back to the highest enabled level. An unmatched model
  starts at its remembered level, else at `off` unless its binding
  stores an explicit default, while the Composer keeps the canonical ladder
  available for manual opt-in. Published levels seed a new binding; an
  explicit binding can opt into a level the catalog omits. Reopening an
  existing session preserves its durable selection; explicitly switching to a
  different model applies that model's remembered level, else that binding's
  default, while selecting the already-active model preserves a manually chosen
  level.
- The model menu lists only enabled, runnable providers with configured model
  bindings. Cached or freshly discovered rows may enrich those configured
  models, but unconfigured discovery results never appear in the conversation
  list; configured IDs remain visible when discovery is unavailable.
- A model row is one line. It shows the alias when the binding carries one and
  the complete wire ID otherwise, clipped with an ellipsis instead of wrapping;
  the row's title keeps the full value for hover and assistive technology. Rows
  carry no capability icons and no context-window count. The recent group has no
  provider heading of its own, so its rows show the model label alone while the
  title keeps the provider name.
- Opening the combined menu starts model hydration before the Model submenu is
  entered. The first visible rows use cached metadata or configured bindings;
  live discovery updates them in the background without replacing a configured
  alias with the wire ID or a second visible name.
- The combined model × reasoning menu opens at `bottom: calc(100% + 8px)` with
  `role="menu"`. Its root has exactly two `role="menuitem"` entries and, when
  the menu lists more than one level, a drag slider with one labeled stop per
  level directly beneath the Reasoning level entry (D458). The slider shows a
  rail with one track dot per stop and a label under each stop; every label
  stays visible and ellipsizes inside its column. The dots row and the labels
  row are full-width n-column grids and the range input overlays the rail at
  full width, inset on both sides by half a column minus the thumb radius, so
  the track dot, the thumb and the label all land on the same column center
  for every stop count. The selected stop's dot and label use the accent
  token, the rest a muted token; the thumb covers the selected dot. Tick
  labels are clickable but not tab stops; the range input is the accessible
  control.
  Hovering either a stop or its label highlights the corresponding label.
  Only unfilled dots brighten and scale to 1.3x; filled stops and the selected
  thumb have no hover effect. Leaving
  the slider clears the preview without selecting or persisting a level.
  A decorative, non-interactive thumb and the filled rail share the range's
  gapless column geometry. The fill starts at the first dot's outer left edge
  and ends at the selected thumb's center, covering the starting dot fully.
  Clicks and keyboard changes move the thumb and
  fill over `--motion-duration-normal` (200ms); a new click retargets from
  the current visual position. Native pointer dragging bypasses transitions.
  Only the requested levels are persisted, never interpolated animation
  positions. Pending selection is optimistic; failure restores the confirmed
  level, and stale completions cannot overwrite a newer choice. Reopening
  starts directly at the current level. Reduced motion disables travel.
  This replaces the earlier timer-driven settle pulse.
  The Model submenu has a search input and sticky provider headings, while
  the Reasoning level submenu starts with `Current model <model> supports
  these reasoning levels` and lists `omit` then the selected model binding's
  enabled levels as the classic radio rows. `omit` persists as the session
  thinking level and sends no provider thinking override (ADR 0295).
  Model rows carry no capability badge and no context-window count: the row
  states one model label, and its title holds the complete value. Image input
  no longer gates attachments: an explicit image always travels, and published
  capability stays informational (D664 / ADR 0334).
  Rows use `role="menuitemradio"`, `aria-checked`, active-row styling, and a
  trailing check. Selecting a concrete model, or a level from the radio list,
  persists the complete session config, clears model filtering, and returns
  to the root without dismissing the menu; slider and tick commits persist
  the last pending level while the menu stays where it is. Closing and
  reopening always starts at the root.
- The model/reasoning trigger shrinks within its toolbar slot. Switching
  reasoning labels, including `off`, must not move the menu horizontally when
  the toolbar bounds are unchanged. Long model names truncate within the
  trigger; the menu continues to follow its anchor on viewport changes.
  This positioning trigger does not scale on pointer press: its measured
  bounds stay stable while opening, including before the first selection
  and after closing and reopening the menu.
- Unknown Custom/OpenAI-compatible models remain at `off` until the user
  explicitly enables a level in Settings. The menu never auto-infers reasoning
  support; after an explicit binding selection it renders the configured level.
- Switching provider preserves an available level, otherwise uses the nearest
  supported level (upward first, then downward); a non-reasoning provider
  persists `off`.
- The combined menu closes on outside mousedown or Escape. In a submenu,
  Up/Down moves the highlighted row, Enter selects from the model search/list,
  and Left returns to the root.
- *(Historical — superseded by D670 / ADR 0343.)* The permission chip remains visible beside the mode selector. Agent and Plan
  show the effective Ask / Accept edits / Auto posture. Goal keeps the same
  geometry but is fixed to the localized Auto label and cannot open a menu;
  its approval card remains the separate place for choosing execution policy.
  The control does not imply that Write/Edit/plugin tools are available.
- *(Historical — superseded by D670 / ADR 0343.)* Goal shares the Plan approval surface (D198). The bar reads its copy from the
  proposal's `kind`, so a goal contract shows the matching approval label and
  artifact opener while the layout and remembered permission split-button stay
  identical. The bar sits in the transparent composer dock, so it paints
  `--ds-bg-composer` with `--ds-shadow-composer` like queued prompt rows rather
  than the in-flow `--ds-tile` wash.

### 11.6 Accessibility

- `role="textbox"` with `aria-label="Message input"`
- Editable text controls never enable browser spellcheck or autocorrect (D145)
- Send button: `aria-label="Send message"`
- Stop button: `aria-label="Stop generating"`
- Queued prompt list: `aria-label="Queued messages"`; each row has an
  accessible Remove button and a Send now button.
- Native file-system drag-over highlights the complete Composer shell with an
  outline that does not change layout; dropping a folder leaves its complete
  path visible in the editable draft, and dropping regular files exposes the
  existing removable chip labels and full paths through their title and
  accessible name.
- Disabled send: `aria-disabled="true"` with tooltip explanation
- The combined model × reasoning chip exposes `aria-haspopup="menu"` and
  `aria-expanded`. Its root entries use `role="menuitem"`; model and reasoning
  rows use radio-menu semantics with `aria-checked="true"` on the selected row.
  Escape/outside click closes the menu; Up/Down, Enter, and Left provide list
  navigation and root return.

### 11.7 MVP constraints

- Clipboard representation selection precedes the rules below: non-whitespace
  `text/plain` takes precedence over accompanying `image/*` copies only when
  all files lack native paths. This keeps Word text editable. Native files,
  any non-image file, and image-only/whitespace-plus-image pastes remain
  attachments. Selected text uses the same large-paste threshold (ADR 0059).
- Pasting one or more OS clipboard files or images saves their bytes into the
  originating session's scratch directory and adds a compact leaf-name
  reference above the textarea. A text-only paste at or below the configured
  `largePasteThreshold` keeps the browser's native textarea behavior; a paste
  above it is saved as UTF-8 in the session's scratch `pasted/` directory and
  inserts an inline temporary-file token at the paste position (D197, D209,
  D262, ADR 0059, ADR 0070, ADR 0131)
- The Composer `+` button opens one native file picker with no type-choice menu.
  While that picker or its import is in flight, repeated clicks are ignored so
  only one composer picker can be active at a time.
  The picker accepts regular files, and the importer classifies each selected
  item as an image or file from its MIME/extension metadata before copying it
  into the active session's scratch `pasted/` directory and adding its compact
  chip; the original absolute picker paths never enter the prompt. Native
  drag-and-drop additionally accepts regular files and folders: file bytes use
  the same bounded paste bridge, while folders remain visible as literal full
  paths and are never copied or traversed.
- The compact chips retain structured kind/name/MIME metadata while keeping
  the textarea free of binary data. An eligible image always becomes transient
  visual input; the published record and the binding's `supportsImages` value
  are informational metadata and never choose the file-path route (D664 /
  ADR 0334). An over-size or unreadable explicit image fails the send with a
  visible coded error instead of an `@<path>` fallback. A document (PDF)
  attachment is a file reference with the same Read workflow whatever the
  binding's `supportsDocuments` override says; that value records declared
  metadata only. There are no visual previews in MVP.
- No voice-to-draft input. The opt-in Live Voice path below is separate from
  the Composer draft and does not restore the hidden Dictation entry.

### 11.7.1 Live Voice preparation, compact call bar, and details

Subject to the existing developer-mode and development-build gate, Live Voice
has four presentation states:

| State | Surface and allowed interaction |
|---|---|
| Disabled | No Live Voice or Live Work Composer icons. Enable only in Settings → Voice. |
| Enabled, idle | One Live Voice icon opens preparation, not a call. Show the exact selected provider and its readiness cause, one default-off bounded-context consent checkbox, and an explicit Start action. The panel carries no explanatory prose: only a blocking cause is stated, because a paragraph of text pushes Start out of reach. |
| Call in progress | One docked desktop widget window: Connecting with Cancel; connected with mute/unmute, End, and Details; Ending until Main and renderer cleanup both settle. |
| Details open | Deliberately opened transcript/provider/work inspection surface; dismissing it does not end the call. |

- The preparation popup uses shared controls and a localized accessible title.
  Opening or dismissing it must not prepare a call, request microphone access,
  initialize media, or contact a voice provider. Start is unavailable when the
  exact selected binding is not ready, even if another binding is ready; show
  the actual readiness cause and a Settings action instead of silently falling
  back to another account. Beyond that it carries no explanatory prose.
- Start defaults to muted and uses the current Composer session as the work
  target after Main validates it against the fresh multi-backend catalog. No
  per-call work-access checkbox or mandatory preselection is required. If there
  is no current session, start unbound and let the user list/select a target by
  voice. Voice target changes apply only to subsequent operations.
- Bounded session-context sharing remains a separate, unchecked call consent.
  It reads only the current target's bounded plain-text history and resets when
  the call ends; it does not grant work permissions or approve actions.
- The compact bar is its own frameless, transparent, always-on-top desktop
  window, not AppShell chrome. It joins every Space and floats above other
  applications, so a call stays visible and controllable while the user works
  elsewhere; in-app navigation cannot hide it, because it is not inside the app
  window at all. The window is dragged through the bar itself and sized to what
  the bar draws, and its placement is remembered and clamped to the work area,
  so a position saved on a wider display can never strand the controls. The
  status row and its controls stay on one row — a folded status line would read
  as two rows of chrome — so the bar reports the width it needs and the window
  grows to it.
- The widget is a view of the call, never its owner. Every press is forwarded to
  the main window, which owns the microphone, the media and the call-scoped
  work, and the resulting state returns through the same authoritative view the
  owner receives. A failure only the owner frame can observe — a refused mute, a
  playback retry that failed — is reported so the bar names it in place next to
  its verbatim `LIVE_*` code; the bar is the only call chrome the user sees. The
  same report carries whether the bound work session waits on a decision the user
  has to make in that session's own card, which the widget window cannot see.
- The main window draws no call bar. It keeps the details surface, which the
  widget's Details action opens after bringing that window forward, and it stays
  the frame that runs the actions. Feature disable hides the idle icon; the
  widget disappears once the call and its renderer cleanup settle. Late Main
  terminal events and renderer media release cannot briefly expose a second
  Start. Unconfirmed media release remains visible, cannot be dismissed into a
  reusable call slot, and suppresses another Start until restart.
- Details never opens automatically during startup or connection. It owns the
  bounded transient transcript (including an empty state), provider identity,
  current work target, per-operation targets, work actions and results. Target
  changes do not retarget existing operations. Close, outside press and Escape
  dismiss the surface only and restore focus to an available trigger. The bar
  remains usable, and dismissing Details never submits or stops work.
- When the bound work session is waiting on the user, the bar keeps a
  persistent waiting line and Details shows the pending request (the asktool
  question as bounded plain text, the tool awaiting permission, or the plan
  awaiting approval *(historical — Plan/Goal removed)*) with an action that opens the exact bound session and
  closes Details. Another session's request is never attributed to the bound
  session, and with no backend waiting evidence nothing is shown. These
  surfaces carry no decision: nothing in the bar or Details can answer or
  approve a permission or AskTool request *(historical: formerly also Plan)*. The voice path may resolve
  the bound session's single open AskTool question by selecting among that
  question's own option labels; a permission approval is still
  only ever made here, in the desktop UI *(historical: formerly also Plan/Goal approvals)*.
- The configurable toggle shortcut retains deliberate direct start from idle
  and end during a call. Direct start also defaults to the current Composer
  session and leaves bounded-context consent off. The startup-cancel shortcut
  only acts when no popup has consumed the key; Escape never ends a connected
  call.

See [Live Voice](../03-runtime/live-voice.md) and
[Live Work](../03-runtime/live-work-session.md) for the unchanged ownership,
permission, and call-scoped work contracts.

### 11.8 Slash commands, @ file references, and clipboard files (D123–D125, D197, D209, D262, D362, D397, ADR 0024, ADR 0059, ADR 0070, ADR 0131, ADR 0221, ADR 0222)

The composer owns an inline autocomplete menu — one component serving two
modes. Focus never leaves the textarea (D125).

Anatomy:

```text
┌──────────────────────────────────────────────┐
│  group label (sticky)                        │
│  ▸ item title      argument-hint   descr.    │  ← kb-active row
│  ▸ item title                      descr.    │
│  …                                           │
│  ↑↓ select · Enter confirm · Esc close       │  ← hint bar (footer)
└──────────────────────────────────────────────┘
[ image.png × ] [ another-file.ts × ]           ← when references exist
[ composer textarea                            ]
```

- Anchored above the input, spanning the full composer width; same elevated
  surface recipe as the model menu (opaque elevated background, dialog
  shadow, subtle hairline, `--radius-lg`); max-height caps with internal
  scroll and `scrollIntoView(nearest)` keyboard follow.
- Slash mode (`/` typed at position 0, cursor inside the first token, no
  whitespace yet): the placeholder teaches `Type / for commands · @ for files`
  (localized in zh-CN), and groups appear in order — prompt templates (name +
  `argument-hint` ghost text + description, project source before
  user-global), app commands (builtin slash aliases), plugin commands,
  extension commands, connected MCP servers, then Skills.
  The core aliases are `/new` and `/compact` alongside the Switch-to-Agent
  `/agent-mode` (the former `/plan-mode` and `/goal-mode` mode-switch aliases
  are removed — D670 / ADR 0343); matched characters highlight in accent.
- Catalog discovery refreshes MCP records and initializes enabled in-scope
  servers through the existing runtime connection path, including on cold start.
  Failed handshakes retain the runtime's explicit retry policy.
- The MCP group exposes enabled user-configured servers that are ready, have
  tools, and are active in the current project. Rows contain a stable
  `/mcp:<URI-encoded-server-id>` and the display label. Individual tools also
  appear as `/mcp:<URI-encoded-server-id>:<URI-encoded-tool-name>`, searchable
  and selectable with the same keyboard and pointer interactions. Tool selections
  activate only that exact tool; server selections retain whole-server behavior.
  No connection addresses, credentials, or tool schemas enter the command
  catalog. Selecting a row only
  inserts text. At send (including steering), main revalidates availability
  against the session project and passes exact server IDs to the runtime.
  The runtime activates that server's currently available tools before the
  provider request, reusing deferred activation without ToolSearch's result
  limit. A short instruction identifies the selected server. Other active
  tools and all permission checks remain in place. The original draft remains
  the transcript's `command`. Activation does not force tool execution or
  guarantee model compliance. An unavailable selection fails with localized
  feedback before opening a turn or replacing history. Native Pi sessions do
  not support Desktop-managed MCP selections. Existing command aliases win
  collisions. See `docs/adr/composer-mcp-invocations.md`.
- Active Skill commands use `/skill:<id>` for builtin, plugin, and user Skills.
  Completion inserts this explicit prefix; sending resolves it to the unchanged
  Skill ID. Unprefixed names are not Skill aliases; existing app commands and
  prompt templates keep their names. Saved Skill mentions remain unchanged.
- A whitespace-delimited `/` later in the draft offers active Skills only.
  Completion replaces only the token under the cursor, so several Skills and
  ordinary text can coexist in one prompt.
- Command descriptions use the space left after the slash name and optional
  title/argument hints. A long description truncates before it can squeeze a
  short command name to an ellipsis, including in narrow composers. Names and
  hints can still truncate when they themselves exceed the available row width;
  neither command rows nor file rows overflow the menu.
- File mode (`@` token at cursor, boundary-preceded): rows persistently show
  only the leaf file or directory name; directories get a trailing `/` and
  continue completion on accept. The complete relative path remains available
  through the row tooltip and accessible name. Accepting a completed file
  (Enter, Tab, or click) replaces the `@` token with an inline `@<leaf name>`
  reference token at the caret — the same token a pasted file produces — whose
  canonical value is the original `entry.path`; the menu closes and that Enter
  does not send. Accepting a directory keeps the literal path in the draft so
  completion can continue. Entries come from `fs/index` (D124, D209, D362). A
  truncation footnote appears when the index is capped; without a workspace the
  menu shows an "open a project" empty state.
- Accepting commands and directories inserts text (`/name ` / `@dir/`);
  accepting a completed file inserts the inline reference token rather than deleting the
  trigger. Immediately
  before dispatch, ordinary references serialize in stable order after the
  visible draft as complete `@path` text using D124's quoting. A generated
  large-paste token is resolved in place to its canonical scratch path exactly
  once; it is not also sent as a structured attachment or appended basename.
  Pasted OS file/image references continue to travel as structured attachments;
  main selects image blocks or path fallbacks from the exact model capability.
  Reference-only drafts are sendable. Builtin/plugin dispatch still bypasses
  the model-ready gate when no prompt text or file reference is sent.
- Copying or cutting a draft selection that contains an attachment reference
  token describes that selection itself: `text/plain` carries the readable text
  the send path would write (`@path`, a session link, or a plugin mark's send
  text) and never a renderer sentinel, while a versioned application-internal
  format carries the ordered text/reference parts. A selection without a
  reference keeps
  the browser's native copy and cut. An internal paste is handled before the
  plain-text and file paths and restores the text, attachment identity, and
  order with fresh reference sentinels on every repeat, for subset and select-all
  selections alike. Cut deletes through the browser's native editing command
  only after the clipboard write succeeded, so undo and redo restore the cut
  text, chips, and reference metadata. The internal format is untrusted input:
  version, session owner, part/character/reference bounds, exact fields, and
  reference kinds are validated, and an absent, malformed, unsupported, or
  oversized payload falls back to its plain text without creating an
  attachment, plugin authority, or filesystem access. A scratch-absolute
  reference becomes readable text when it would be restored in another draft
  whose session cannot resolve it; workspace-relative and shared
  `attachments/` references keep their chips.
- A `pi-desktop://session/<id>` link in the draft is the reference itself: no
  new trigger symbol joins `@` files and `/` commands, and the link stays
  visible plaintext while the draft is unsent. Immediately before dispatch,
  main resolves each link to another conversation in the same project into a
  bounded excerpt attachment (§20B). An unknown id, a self-reference, and a
  conversation in another project stay plaintext.
- Primary-Agent selection is a picker: choosing another Agent applies its persona
  to the next turn through the normal prompt path so the user turn remains in
  the transcript. The Switch-to-Agent `/agent-mode` alias (`builtin.mode.agent`)
  resets the idle session to the builtin `default` (or the configured default);
  sent alone it remains local without creating an empty transcript turn, and
  with a prompt body the body is sent as the visible user turn (§7 of
  `04-builtin-commands.md`). The former `/plan-mode` and `/goal-mode` aliases
  are removed (D670 / ADR 0343).
  An alias-only command remains local. The composer is cleared only after
  the local action or prompt dispatch is accepted; a failed dispatch retains
  the complete visible draft and references for retry.
- Accepted prompt dispatch retains a renderer-only, session/turn-scoped
  structured undo snapshot while the turn remains unanswered. Smart Stop
  restores that snapshot in its original reference order instead of copying
  serialized message paths back into the textarea. Stop after reply start does
  not restore or duplicate the submitted draft.
- After the representation selection in §11.7, a file paste requires at least
  one `File`. The renderer transfers bounded file bytes, name, and MIME
  metadata to Electron main with the durable session id. Main validates the
  session, writes unique sanitized files under
  `<data_dir>/scratch/<sessionId>/pasted/`, and returns each UUID-backed
  absolute path with its sanitized original leaf name and kind. The composer
  displays the leaf name, keeps the structured reference in session-scoped
  transient state, and serializes its `@path` inline in the prompt text, at the
  position the chip held in the draft. Main stores
  image bytes under `attachments/<sha256>` and sends visual input only when the
  selected model's effective binding capability accepts images and the 10 MB
  inline bound is met; otherwise it appends a safe `@path` fallback. An image the
  draft named inline records that text on the attachment (`inlinePath`), which is
  what places the model-facing image block at the user's position and what the
  transcript and a restored session read back. Editing and resending that turn,
  regenerating it, and retrying the answer all send the recorded `inlinePath`
  with the stored `attachments/<sha256>` ref, so the resent turn still shows one
  image at its original place instead of the path text plus a trailing chip;
  an edit that removes the text keeps the attachment in the trailing position,
  never in both. SVG inputs
  (`image/svg+xml` or `.svg` extension) are always classified as files, never
  as model images, regardless of vision capability (see
  `03-runtime/svg-attachment-input.md`). Removing
  a chip does not delete
  scratch bytes. A text-only paste longer than `largePasteThreshold` follows
  the same bounded session bridge with generated `text/plain` UTF-8 bytes,
  inserts a sentinel-backed `pasted-text-*.txt` chip at the original selection,
  and keeps its canonical path mapping in the renderer draft. Clicking the chip
  or activating it with Enter/Space reads the bounded text file, replaces the
  sentinel with editable text at that position, removes the reference, and
  places the caret after the inserted content; a failed or unsupported read
  leaves the chip unchanged. The turn that sends such a draft carries the file's
  text rather than the path. Only this payload is marked `origin: "auto-text"`,
  so Electron main files it under the session's owned
  `<data_dir>/scratch/<sessionId>/pasted/text/` directory, and it replaces the
  plain-text marker that resolves inside that directory with the file's exact
  UTF-8 text in the prompt handed to the model. The first model-visible user
  message therefore holds the pasted words, exactly as copied — leading blank
  lines, indentation, and a trailing newline included — with no Read step. The
  draft, the transcript, and the persisted message keep the compact chip. The
  owned directory is the only provenance: an `@path` the user typed, a picked,
  dropped, or pasted file (which keeps its own name one level up under
  `pasted/`), and a paste saved before that directory existed all stay
  references, and a paste file that cannot be read, a swept session scratch
  directory, or a file over the paste byte bound fails the send with a coded
  error instead of sending the path. The default threshold is 600 characters and is
  persisted in app settings. Pasting either files or oversized text counts as
  input, so the home composer materializes the startup-only home draft into a
  durable session before saving when no active session is available. The scratch
  lifecycle removes pasted files with the session and never dirties the
  workspace git tree.
- A `+` picker selection follows the same session ownership and chip flow: the
  renderer materializes a home draft when needed, sends a one-shot picker token
  through `composer/importFiles`, and keeps only the returned scratch
  references. The native file picker accepts regular files only; Electron main
  owns the selected paths and applies the same size limits before copying.
- Reference chips wrap within the prompt area, expose the canonical path in
  their tooltip and accessible name, and provide a focus-visible localized
  remove button that restores textarea focus. Duplicate leaf labels remain
  separate because identity and dispatch use the canonical path, not the name.
  Text/plain and `.txt` chips are also keyboard-focusable buttons: clicking or
  pressing Enter/Space expands their bounded contents into editable draft text;
  binary, image, oversized, or failed reads keep the chip. Ordinary files stay
  compact chips. Unsent images render as the same compact inline chip inside the
  editable draft, at the insertion point, with the image glyph and leaf name.
  Hovering one reveals a read-only preview card of its bounded data URL above
  the chip, or below it when the chip sits on the first line; moving the pointer
  away, typing, scrolling, resizing, or opening the modal dismisses the card,
  and the card never takes pointer events from the draft. A restored image
  reference without an inline token gains one, so a cache written before inline
  image chips, a restored queue entry, or a prefill still shows every image.
  Reference metadata survives text selection, editing, undo, and session
  switching; the chip's own remove button drops the attachment. Image-only
  drafts enable Send; a rejected send restores both text and attachments even
  when rejection precedes the next render. No separate explanatory
  vision-status row is rendered.
  Clicking an image chip or pressing Enter/Space on it opens a modal image
  preview, without
  sending the draft or changing the work-panel tabs. Inside the dark viewport,
  the image is horizontally and vertically centered, keeps its aspect ratio,
  and initially fits available space without upscaling small images. The
  preview supports zoom, fit reset, original-image download, and previous/next
  navigation across the draft's images. Dragging with the primary pointer or
  scrolling pans the image at any zoom; pointer capture keeps a drag continuous
  outside the image, and release/cancel ends it without dismissing the modal.
  A visible portion remains in bounds. Fit reset and switching images recenter
  the image; switching images also resets zoom. Escape,
  the close button, or a blank-area click dismisses it and restores the prior
  input focus/caret. Focus remains inside the modal, and native plugin surfaces
  are hidden while it is open. The remove button never opens or submits.
  Preview cards and the modal use the bounded, contained `fs/readImageDataUrl`
  bridge, including allowed scratch files when no project is open. Missing,
  unsupported, oversized, or undecodable images show a retry state and retain
  the draft. Session/project changes or removal of the selected attachment
  dismiss the preview; late reads cannot replace a newer image.
  The same dialog opens for a sent message's viewable image attachments (§8.3), with the message's viewable images as its navigation set; bytes for the dialog's current image travel through the same contained bridge.
- Sent template invocations render in the transcript as a monospace command
  chip from the message's `command` field instead of the expanded body.
- Sent `@path` file references (quoted or unquoted) render as the same compact
  leaf-name chip as the draft. Clicking one completes the reference through
  `pi-desktop/fs/resolveRef` — against the whole open project, its group's
  folders primary first (ADR 0263) — and opens where it resolved: a project file
  in the bundled `pi.file-manager` view (the host `file:` tab when that view is
  unavailable), a session-scratch or attachment file in the host `file:` tab,
  and a `.html`/`.htm` page of the primary folder in the side browser. A
  positioned `path:line` reference uses the host read-only `file:` tab and
  scrolls the requested line into view. A
  primary-folder file is addressed to the view as a project-relative path and a
  sibling-folder file as an absolute one, which is also how scratch and
  attachment files are addressed. A reference that matches no file opens nothing
  and reports itself, as does right-clicking it: the file-reference menu offers
  that file's own folder in the system file manager and copies its full path or
  its project-relative path. The same items are offered on a sent `@path` chip,
  an inline code span, a markdown link, a local image, a tool row's file path,
  and a path in a tool result's file or match list, through the same completion
  and the same address; a file outside the project has no relative path to copy
  and says so instead.
  The OS default application is no longer what this click does. HTTP(S)
  URLs stay text links. Plain clicks follow the Link open destination setting,
  and right-clicking a URL exposes the same external, work-panel, and copy
  actions.
- States: keyboard-active row uses the shared `kb-active` treatment; empty
  query lists everything (slash) / recently indexed order (file); zero
  matches renders the localized empty row and the menu counts as closed for
  key handling.

---

## 12. Model selection

### 12.1 Purpose

Model selection is part of the Composer's combined model × reasoning menu in §11;
there is no separate top-bar model selector.

### 12.2 Anatomy

```text
[✨ model-name · reasoning level ▾]
```

### 12.3 States

| State | Appearance |
|---|---|
| Configured | shows the current model and reasoning level, clickable from the Composer |
| No provider | muted model text with a settings entry in the Composer menu |
| Running | remains available for next-turn configuration |
| Dropdown open | model and reasoning entries open in-place submenus |

### 12.4 Interactions

- Click: opens the Composer menu with model and reasoning entries
- Cached provider models are available on the first open after restart; opening
  the menu begins hydration before the Model submenu is entered, and a
  background refresh updates the list without clearing it first
- Select: switches model for current session
- On the home/new-session draft, selecting a model also updates the Composer's
  Thinking capability and level from that exact catalog model before the first
  message creates the session.
- Keyboard: up/down arrow in dropdown, Enter to select, Escape to close
- Long option labels may ellipsize inside the compact menu; each option renders
  one display name only, falling back to the model ID when no display name is
  available. The native hover tooltip exposes that complete display name
  without resizing or reflowing the menu; the model ID is not rendered as a
  second visible label. A configured model alias is applied from the persisted
  binding on both the initial and refreshed row. For an OAuth provider, the
  group heading uses its non-secret account label when present, so duplicate
  vendor accounts remain distinguishable without appending the label to a
  model row.

### 12.5 Accessibility

- The Composer model × reasoning chip exposes `aria-haspopup="menu"` and
  `aria-expanded`; its current value is announced via `aria-label`
- Model and reasoning rows: `role="menuitemradio"` with `aria-checked`

### 12.6 MVP constraints

- No model favorites/pinning
- No custom model creation from selector (use settings)
- Dropdown shows model bindings configured for enabled providers only;
  provider discovery enriches those rows but does not expose additional
  conversation models.

---

## 13. ProjectPicker

### 13.1 Purpose

Control in Topbar showing current workspace. Allows opening or clearing a project folder.

### 13.2 Anatomy

```text
[folder icon] /path/to/project   or   "No project"   [open button]
```

### 13.3 States

| State | Appearance |
|---|---|
| Active project | folder name shown, clickable path |
| No project | "No project" muted text + "Open folder" link |
| Opening | disabled, "Opening..." spinner |

### 13.4 Interactions

- Click path: opens system file dialog to select folder
- "Open folder": same action, explicit button
- "Clear project": explicit clear button

### 13.5 Accessibility

- Current project: `aria-label="Current project: /path/to/project"`
- "No project": `aria-label="No project open"`
- Open button: `aria-label="Open project folder"`

### 13.6 MVP constraints

- Project selection may activate a retained tab or add a new local project
  tab; the host still exposes one selected workspace
- No project status indicators beyond path display

---

## 14. StatusBar

### 14.1 Purpose

Optional bottom bar showing runtime status indicators. **Deferred from MVP** — mentioned in IA but not implemented in M1–M3.

### 14.2 MVP constraints

- Not implemented in MVP
- Status indicators (running/error/idle) shown in Topbar instead
- Future: separate spec when implemented

---

## 15. Empty states

### 15.1 Purpose

Guidance surfaces when key data is absent. Must always provide an **action link**, not just a message.

### 15.2 States

| Context | Message | Action |
|---|---|---|
| No sessions | "Start your first conversation" | "New Task" button → focus composer |
| No provider | "No model provider configured" | "Add provider" link → Settings → Agent → Providers |
| No project (any primary Agent) | "No project open — workspace tools unavailable" | "Open folder" button → ProjectPicker |
| Session empty (first message) | Contextual placeholder guidance (`chat.placeholder`, command/file hint, or keyboard hint) | N/A |
| Home empty (first message) | Contextual placeholder guidance (`chat.placeholderHome`, home command/file hint, or keyboard hint) | N/A |

### 15.3 Layout

- Chat home empty: single scrollable stack (hero → optional checklist) centered
  in MainChat, with a bottom-reserved composer sibling; task entry starts
  directly in that composer without a starter-card or quick-action layer. The
  underlined project name in a project hero is a switcher, not a folder
  picker; extra actions clone a git repository or open another local folder.
  Opening a project with no session yet shows that same project hero, so the
  empty home never hides which project a task would join.
- Other empty surfaces: text-xl heading + text-sm description + primary action
- Icon (48px Lucide / brand mark) above heading where applicable
- Background: bg-primary (transparent, not a card)

### 15.4 Accessibility

- Action buttons are keyboard-focusable
- `aria-label` on icon providing context description

### 15.5 MVP constraints

- No animated empty-state illustrations
- No product tour overlays (per [05-onboarding.md](05-onboarding.md) §6)

---

## 16. Command palette surface

### 16.1 Purpose

**Status: merged into the global search surface.** The command palette overlay was removed; its command list (built-in + plugin commands) now renders as the "Commands" section inside `SearchDialog` (opened with Cmd/Ctrl+K or Cmd/Ctrl+Shift+P). Defined in [04-builtin-commands.md](04-builtin-commands.md) and surfaced by the global search component spec.

### 16.2 Anatomy

```text
+----------------------------------------------+
| [search input]                               |
| ───────────────────────────                  |
| Results list (scrollable)                    |
|   Category: Session                          |
|     ▸ New Task                               |
|     ▸ Delete Current Session                 |
|   Category: Primary Agent                    |
|     ▸ Select Primary Agent                   |
|     ▸ Reset to Builtin Agent                 |
|   Category: Turn                             |
|     ▸ Abort Active Turn                      |
| ...                                          |
+----------------------------------------------+
```

### 16.3 Layout

- Position: centered overlay, max-width 480px, max-height 360px
- Background: bg-elevated-opaque (elevated floating surface, consistent with `.dialog` / `.search-dialog`), radius-lg-plus, shadow-dialog
- Z-index: `z-command-palette` (60)
- Backdrop: semi-transparent bg-primary (0.5 opacity)

### 16.4 Interactions

- Search: filters commands by title and keywords
- Keyboard: arrow up/down navigate, Enter execute, Escape close
- Click: execute command

### 16.5 Accessibility

- The standalone palette overlay no longer exists; commands are part of the global search dialog (`role="dialog"`, `aria-label` from `nav.search`).
- The "Commands" section uses the same `role="listbox"` / `role="option"` semantics as the other search result groups.
- Search input auto-focused on open; arrow up/down navigate, Enter executes, Escape closes.

### 16.6 MVP constraints

- No sub-command nesting (flat list)
- No command history/recents
- Plugin commands appear alongside builtin commands

---

## 17. Toast

### 17.1 Purpose

Transient, non-blocking feedback for completed actions and failures that have no inline surface (background events, cross-page confirmations). One global stack — never per-page toast markup.

### 17.2 Anatomy

```text
                        ┌  toast-viewport (fixed top-center, z-toast) ┐
                        │  ┌──────────────────────────────────────┐ │
   newest, at anchor →  │  │ (✓)  Provider saved               ✕  │ │
                        │  ├──────────────────────────────────────┤ │
   oldest, pushed down →│  │ (i)  Message text                 ✕  │ │
                        │  └──────────────────────────────────────┘ │
                        └───────────────────────────────────────────┘
```

- `ToastHost` (in `components/Toast.tsx`) renders the stack; mounted once per shell branch in `App.tsx`
- Each card: 16px variant icon (semantic tint) · message · X dismiss button
- Surface: `bg-elevated-opaque` + 1px `border-subtle` + `shadow-dialog`, radius-md-plus — same floating family as menus; metrics in [07-ui-design-system.md §11.8](07-ui-design-system.md#118-toast)

### 17.3 API

State lives in the app store (`useAppStore`):

```ts
showToast(message: string, options?: {
  variant?: "info" | "success" | "warning" | "error"; // default "info"
  duration?: number; // ms; default 4000 (error 8000); 0 = sticky
});
dismissToast(id: number); // ToastHost internal / tests
```

### 17.4 Usage rules

| Rule | Detail |
|---|---|
| Variant semantics | `success` = a user action completed (saved, created, loaded). `error` = an operation failed (every `catch` path). `warning` = degraded/at-risk state that self-resolves. `info` = neutral notice (context echo, "not available yet"). |
| Errors always toast as `error` | `showToast(e instanceof Error ? e.message : String(e), { variant: "error" })` — never the default variant |
| No caller timers | Auto-dismiss is owned by the toast system; callers must not `setTimeout`-clear |
| i18n | Messages come from the i18n catalog (D073); raw host/provider error strings pass through unchanged |
| Not for blocking flows | A tool decision uses the inline PermissionCard, not a toast |
| Not for inline validation | Field-level errors render next to the field; message-bound provider failures render as assistant error messages in the transcript |
| Host-pushed toasts | Plugin/main-process toasts arrive via `api.onToast` and render as `info` |

### 17.5 Behavior

- Auto-dismiss 4s (error 8s, `duration: 0` sticky); hovering a card pauses its timer, leaving resumes with remaining time
- Stack caps at 4 — oldest drops first; re-raising an identical message+variant restarts the existing toast instead of stacking a twin
- Newest toast enters at the top-center anchor (slide-down 200ms ease-out) pushing older cards down; exit is a 150ms ease-in fade
- Dismiss X always available; every card is an explicit non-drag pointer target
  so hover pause and dismissal remain interactive where the top-center stack
  overlaps frameless titlebar drag chrome
- Reduced motion keeps animations near-zero-duration so removal (bound to
  `animationend`) still fires

### 17.6 Accessibility

- Viewport is `aria-live="polite"`; `success`/`info` cards are `role="status"`, `warning`/`error` are `role="alert"`
- Dismiss button labeled with `toast.dismiss` catalog key
- Icons are `aria-hidden`; the variant is conveyed by the announced role, not color alone

### 17.7 MVP constraints

- No action buttons inside toasts (post-MVP; use the inline error banner for actionable errors)
- No progress/loading toasts — running state belongs to the working indicator
- No toast history surface

---

## 18. Inline import workbenches

### 18.1 Purpose

Model configuration, external skills, and MCP imports live in the Settings
pages that own the records they create. Settings does not provide a session
import destination; plugin session imports remain available through the plugin
API and keep their existing ownership and project-binding rules.

### 18.2 Shared anatomy

Each owning page has an import toggle. The toggle reveals an inline workbench
that remains mounted while closed, preserving a scan result and selection until
the scope changes or the user scans again.

```text
Models:    Providers                         [Import from other tools] [Add provider]
Skills:    [All | Global | Project] [Search] [Scan other tools] [New] [Market]
MCP:       [All | Global | Project] [Search] [Scan other tools] [Add] [Market]

[ ] Found 3 · 1 selected                         [Scan] [Import selected (1)]
CLAUDE CODE                                                            1
[ ] example-server     node                                  [stdio]
```

- Scanning is explicit; opening the panel never starts a scan.
- A successful scan replaces its candidates, clears the selection, and shows
  source groups expanded. Group headers disclose their rows and expose localized
  counts.
- Candidate rows are selectable tiles with source, identity, concise metadata,
  and any kind-specific badge. Secrets are never displayed.
- The toolbar and group checkboxes expose checked, unchecked, and indeterminate
  states. Import remains disabled until at least one candidate is selected.
- A scope change resets the Skills or MCP panel so candidates from one target
  cannot be imported into another by mistake.

### 18.3 Capability scope

- The destination is the current Global / Project filter. The All filter
  targets Global, matching the existing create action.
- Project scope requires a selected project. The import toggle is disabled when
  Project is selected without a project path.
- Project scans receive the selected path, and imports carry both the level and
  path through IPC to host-core. The same scope is used when preserving a
  source MCP server's disabled state.
- Skills keep their existing copy / link mode. A successful import refreshes
  the capability list and scan results.

### 18.4 Accessibility and responsive behavior

- The import toggle is a button with `aria-expanded` and `aria-controls`; its
  controlled panel is hidden when closed.
- Disclosure buttons expose `aria-expanded` and reference their group body with
  `aria-controls`.
- Global, group, and row checkboxes use the shared checkbox control and carry
  localized accessible names.
- Group labels and counts wrap within the available Settings content width;
  the toolbar actions wrap on narrow windows without horizontal page scrolling.

### 18.5 ModelConfigImportPanel

Models exposes model configuration scanning from the Providers section. Scan
candidates from Claude Code, Codex, OpenCode, Pi, and CC Switch. Rows show the
provider name, model count, host, source, and an API key / No API key badge; no
raw secret reaches the renderer. Stored API keys are saved through the host
secret store. OAuth and subscription logins are not copied. Re-importing an
equivalent provider (normalized URL, API style, and credential) is skipped;
different credentials at one endpoint remain separate providers. If no default
model exists after import, the first created provider becomes the default.

### 18.6 External skill import

Skills exposes its external scan from the page toolbar, alongside New and
Market. The scanner covers supported Claude and Pi skill stores. Candidate
rows show the name, description or source path, and file / folder shape. The
copy / link option stays in the workbench. Imported skills follow the selected
Global / Project scope and project path, then the list and scan results refresh.
The native file and folder import actions in the level groups remain available.

### 18.7 External MCP import

MCP exposes its external scan from the page toolbar, alongside Add and Market.
The scanner covers supported Claude Desktop, Claude Code, Cursor, Codex,
OpenCode, and ChatGPT Desktop stores. Candidate rows show a label, safe
metadata, source, and transport. URL metadata is reduced to its host so
userinfo, paths, and query credentials never render; environment and header
values are not shown. Imported servers follow the selected Global / Project
scope and project path. A disabled source server remains disabled after the
host write succeeds.

## 19. ProviderStudio (Settings → Agent)

### 19.1 Purpose
Modern model-configuration surface for adding OpenAI-compatible providers,
reviewing readiness, and managing connection/default behavior without a dense
form dump. Vendor-account identity and default-model editing live in the same
surface, while model metadata remains owned by models.dev and transport
compatibility remains owned by pi-ai.

### 19.2 Anatomy

Each AI service card can be dragged from its non-interactive surface. After a
small movement threshold, the card follows the pointer and surrounding cards
animate into the proposed slot. Dragging near the list edge scrolls it. Releasing
saves the previewed order; Escape, pointer cancellation, focus loss, unmount or
catalog changes cancel the drag. Buttons and form controls retain their actions.
There is no separate drag handle. A focused card accepts Up/Down to move one visible row. Saving blocks further
moves; a failed save shows an error and restores the accepted order. Late catalog
responses cannot restore an earlier order. Composer All models groups follow the persisted order. Sorting changes neither the selected
default nor provider configuration. OAuth accounts remain in their separate section.

1. **Model selection** — chat models are selected in the Composer. Its first
   menu has persistent search, up to three recent available provider/model pairs,
   and an inline Other models disclosure. Without history, it shows all models.
   New chats inherit the last actually used available model. Only accepted
   message submission updates that preference; selection and reasoning changes
   alone do not count as usage.
   Existing chats keep their own binding. The fixed chat-default
   picker and service Make default action are absent. The independent image
   model row remains when image-generation candidates are configured.
2. **Vendor accounts** — account labels, configured models, Test connection,
   and Remove actions remain available through the shared service list and
   account editor. The first binding remains the provider compatibility default.
3. **Providers head** — section title + primary Add provider action; its
   button treatment matches Add account
4. **Dialogs** — both the vendor-account edit dialog and the provider dialog
   render the same model picker component (D270): the account dialog carries the
   account label plus that picker, and the provider dialog adds the connection
   fields (name, base URL, API style, API key). In both, the picker is a
   fixed-position searchable multi-select model picker with free-form custom
   model entry and a compact configuration list. Each selected model is a
   scannable row with its ID, source, capabilities, and token limits; the row
   expands in place to a compact sheet: optional alias (hint as a title
   tooltip), context window and max output as a two-column numeric pair
   without native spinners, seven thinking-level chips, a constrained
   default-thinking select on the thinking label row, and one wrapping row
   for attachment and delegation checkboxes. The seven thinking controls use
   the canonical values as-is and are not localized. Each numeric limit is
   topped by a preset ladder of five compact chips (context window
   128k/256k/312k/500k/1M, max output 4k/8k/16k/32k/128k) in the thinking
   chips' segmented-track language: clicking a chip writes its token count
   into the input, the input stays hand-editable, and the chip matching the
   current value is highlighted; the labels use the canonical values as-is
   and are not localized. The thinking label,
   optional catalog hint, and default selector sit above one compact,
   keyboard-operable
   grouped control that spans the pane; its seven options share the width
   equally and wrap only when the pane is narrow. The first row starts
   expanded and additional rows start collapsed so large model sets do not
   become a wall of repeated forms.
5. **Provider cards** — avatar initials, badges (default / secret state), host + first model, Test / Make default / Delete

### 19.3 States
| State | Presentation |
|---|---|
| Empty | Defaults shows No default; empty panels expose their primary add actions |
| Populated | Accounts and AI services list their rows; add/edit flows open modal dialogs |
| Account editor | The account label plus the shared model picker (D270): the account's models, per-model limits, and thinking levels are all editable here, with suggestions coming from the authenticated account's entitlements when available, free-form IDs still accepted, and the picker's fixed layers not changing dialog layout or getting clipped by dialog overflow |
| Default provider | Card gets subtle accent wash + default badge; Make default hidden |
| Secret missing | Warning badge "No API key"; test may fail closed |
| Busy row | Test/update/delete actions disabled for that card |

### 19.4 Interactions
- Add provider opens a modal dialog on a full-window overlay portaled to `#pi-desktop-overlays` on the document element (it can shrink below its 1040px preferred width). The chooser groups unconfigured API-key providers declared by loaded plugins under their optional category, searches their category / plugin / provider / endpoint / model labels, and shows the plugin name and endpoint on each tile. Selecting one opens a Host-owned key form for its existing provider row; saving uses the provider secret path and removes that row from the chooser. Category and provider metadata render as text. Focused credential fields keep their 2px accent ring fully visible: the scrolling body reserves that gutter instead of clipping the ring. Cancel/close resets fields and dismisses the dialog
- The model picker searches and toggles multiple models without using a native
  multiple select. Its portaled menu closes on outside press, Escape, scroll,
  and resize; model selection immediately adds or removes its configuration
  row. Configuration rows stay compact until expanded; expanding one row does
  not expand or collapse any other row.
- Model rows show the published context and output limits. A generic runtime
  fallback is not shown as a published limit; Settings displays an em dash
  until models.dev publishes a value or the user pins one in Advanced.
- The two model panes remain side by side when the viewport is wide enough,
  including short wide windows; their lists scroll inside the panes. They stack
  only when the viewport is too narrow for readable columns, and their lists
  remain reachable in that layout.
- The left-pane list header carries a checkbox that selects or clears every
  currently visible row. A search filter narrows which rows "all" means;
  already-chosen bindings keep their advanced overrides. The checkbox is
  checked when every visible row is chosen, unchecked when none are, and
  indeterminate when the visible set is mixed.
- The same header has a compact Fetch list action that re-probes the service
  immediately. It stays disabled when no discoverable endpoint is ready, while
  a probe is in flight, or while saving. Idle-with-a-valid-URL (the edit
  debounce) stays enabled so the action can skip that window. Current rows
  stay on screen until the live answer replaces them.
- The right-pane header carries its own search field that filters the
  configured models as the user types. It matches the model id, its alias, and
  the catalog display name case-insensitively, so a friendly name finds the id
  it stands for. The count beside the title still reports every configured
  model; a filter that matches nothing shows its own message rather than the
  "nothing chosen yet" one. A model that is added — by checkbox, select-all, or
  hand-typed id — keeps that field only while the filter still shows it; an
  emptied list drops the filter, so a new row never arrives out of view and no
  query is stranded in a field the user can no longer clear.
- Adding a custom model validates non-empty and duplicate IDs, adds it to the
  top-level option list, selects it, and applies 128,000 context / 8,192 max
  output / no thinking defaults. Removing its selection does not delete the
  custom option.
- Model IDs and names are selectable text inside the otherwise non-selectable
  shell. A click that carries a text selection does not toggle the row
  checkbox, so drag-to-copy and click-to-toggle coexist (ADR 0192).
- The alias is a display label only: a non-empty alias names the model in the
  composer chip and the picker, while the configuration row and the transcript
  badge keep the real ID. Clearing the field restores the catalog's published
  display name.
- Save creates or updates the provider with `models: ModelBinding[]`, stores
  the secret, sets the first configured model as the legacy/default model for
  older consumers, and refreshes the list
- Test connection calls `providers.testConnection` and toasts success/failure
- Edit account saves `oauthAccountLabel`, `defaultModelId`, and the full
  `models: ModelBinding[]` with explicit thinking selections through
  `providers.update`, exactly like the provider dialog; the account's default
  model remains the head binding, and when the account is the global default,
  its model selection updates with it
- Test connection on an account resolves that account's OAuth authorization and toasts success/failure
- Optional OAuth text prompts keep Continue enabled for an empty value and
  submit the trimmed value so vendor-defined defaults remain usable; secret and
  manual-code prompts still require non-empty input
- Context, output, thinking-level, and default-thinking edits persist per model
  through `providers.create` / `providers.update`; runtime callers continue to
  use the first configured model until multi-model conversation selection is
  implemented
- Make default updates `defaultProviderId` / `defaultModelId` only

### 19.5 Accessibility
- Segmented controls expose `aria-pressed`
- The discovered-list header checkbox has a localized accessible name
  (Select all / Deselect all) and an indeterminate state when only some
  visible rows are chosen
- Enter-to-send uses `role="switch"` + `aria-checked`
- Model configuration rows expose `aria-expanded` and reference their details
  with `aria-controls`; collapsed details are removed from the tab order
- Card actions keep visible text labels; thinking select has an accessible name
- Both model-list search fields carry a localized accessible name, and the
  chosen-list one is disabled while saving or when nothing is configured
- Empty regions and account actions expose localized labels

### 19.6 MVP constraints
- OpenAI-compatible path only in the provider composer (vendor marketplace deferred)
- No raw secret redisplay after save
- No catalog browser yet; custom model id remains first-class

---

## 20. NotificationInbox (D117)

### 20.1 Purpose

Expose the bounded, host-owned history of task completion and failure events
the user did not already see in the focused current chat, without turning
transient toasts into history. The inbox is local-only and durable across app
restarts.

### 20.2 Anatomy

```text
Sidebar footer                                        Popover (360px max)
[Bell (12)]  ->  [Notifications]       [All | Unread] [Mark all read] [Clear]
                 ------------------------------------------------------------
                 [unread dot] [check] Task completed              2m
                                      Session title
                 ------------------------------------------------------------
                              [x]     Task failed                  9m
                                      Session title · ERROR_CODE
```

- Trigger: 32px Lucide `Bell` icon button at the right of the expanded sidebar
  footer, replacing the former Help shortcut. The main titlebar has no
  duplicate. A compact badge renders `1`–`99` and `99+`; its accessible label
  retains the exact count (the durable store is capped at 200).
- Popover: width `min(360px, calc(100vw - 24px))`, opens above and to the right
  of the footer, and is no taller than the available window, with one internally
  scrollable row list.
- Header: localized title, `All` / `Unread` segmented filter, Lucide
  `CheckCheck` mark-all-read button, and Lucide `Trash2` clear button. Icon-only
  actions carry localized tooltips and accessible names.
- Row: unread dot, semantic completion/failure icon, localized event label,
  snapshotted session title, optional stable failure code, and localized
  relative time. Rows are dense `--radius-sm` tiles stacked with a 2px gap
  (D297), not cards and not hairline-separated.
- Display title/body are derived at render time from `kind`, `sessionTitle`,
  and optional `errorCode`; no localized title/body string is persisted.

### 20.3 States

| State | Behavior |
|---|---|
| No unread | Bell has no badge; Mark all read is disabled |
| Unread | Badge shows count; unread rows carry dot and stronger label weight |
| All empty | Centered compact “No notifications” empty state; list actions disabled |
| Unread empty | “You're all caught up”; All filter remains available |
| Loading/refresh | Preserve current rows and filter; disable mutations until refresh settles |
| Mutation failure | Keep the existing list and announce an error toast; do not optimistically lose rows |

### 20.4 Interactions

- Bell toggles the popover. Opening does not implicitly mark anything read.
- `All` shows the newest retained rows; `Unread` filters to `readAt == null`.
- Selecting a row first calls `notification.markRead`, closes the popover, then
  activates the row's durable session (including its project when applicable)
  and scrolls the transcript to its latest content. The successful read also
  dismisses the matching task-native banner before a late activation can
  surface it again.
- Restoring/focusing the app from its taskbar or Dock while an unread terminal
  outcome's session is already visible in the chat marks that session's
  matching durable notifications read; it does not mark outcomes belonging to
  other sessions.
- Mark all read is idempotent and preserves rows; it dismisses every outstanding
  task-native banner. Clear deletes every inbox row, dismisses all task-native
  banners, and leaves sessions, transcripts, and turns intact. These actions
  remain available for successful completions hidden from the failure-only
  bell list, so the taskbar unread badge can be cleared from the popover.
- `notification.changed` updates the visible list and badge only for a new
  durable id. A duplicate id, or a delayed event for an acknowledged/cleared
  row, is ignored. Opening the
  popover also refreshes the bounded list from host-core. A
  `notification.activated` event from Electron follows the same session
  activation path as a row click.
- Completion/failure enters the durable inbox unless the main window is
  visible/focused and the exact finishing session is the current chat. A
  focused background session still enters the inbox without a native banner;
  an unfocused current session enters the inbox and receives a native banner.
  Clicking the banner restores/shows and focuses the main window before
  emitting `notification.activated` for the matching session.
- Aborted turns, interactive permission/ask prompts (historical: formerly also Plan prompts), scheduled reminders,
  and plugin notifications do not enter this inbox. Interactive prompts may
  use the source-aware native surface while the app is focused on a different
  session.

### 20.5 Accessibility

- Popover is a labelled, non-modal `role="dialog"`; the row collection is a
  semantic list and every row is one button with a complete localized name.
- Opening focuses the first unread row, otherwise the first row, otherwise the
  `All` filter. `ArrowUp` / `ArrowDown`, `Home`, and `End` move among rows;
  `Enter` / `Space` activate the focused row.
- `Tab` follows DOM order through filters, header actions, and rows without a
  focus trap. `Escape` or outside press closes the popover; Escape restores
  focus to the bell.
- Badge changes are announced through one polite status region using the exact
  unread count. Completion/failure meaning uses icon, text, and accessible
  name, never color alone.
- Native notification accessibility and activation semantics use the platform
  API; the renderer does not recreate native banners.

### 20.6 Constraints

- The list contains only `task.completed` and `task.failed` records produced
  from unseen terminal agent turns. Visible-current results and `aborted` turns
  are intentionally silent.
- At most 200 newest rows are retained globally. There is no pagination,
  scheduled notification source, durable permission-notification source,
  preferences page, notification permission prompt, or cloud sync. Interactive
  prompt banners are transient native surfaces outside the inbox.

---

## 20A. ScheduledWorkspace

### 20A.1 Purpose

Read and operate scheduled tasks: what each task did last, what it will do next,
and the transcript of any run — without leaving the route. See
[desktop automations](../../adr/scheduled-desktop-automations.md) and issue #1291.

### 20A.2 Anatomy

A task column beside the selected task's page:

```text
TASKS (2)                     │ Nightly dependency check   [Enabled] [Run now][Edit][Pause][Delete]
● Nightly dependency check    │ LAST RUN   Failed · 2 hours ago · 1m 12s
  Daily · 09:05               │ NEXT RUN   in 21 hours · Jan 3, 2026, 9:05 AM
  Failed · 2 hours ago · 1m12s│ CADENCE    Daily · 09:05
○ PR sweep           [Disabled]│ PROJECT   ~/project  PERMISSION Auto  MODEL custom / fixture
  Manual                      │ INSTRUCTION  Summarize the dependency state…   [Show full instruction]
  Not run yet                 │ RUN HISTORY (2)
                              │  Failed    Jan 2, 2026, 12:00 AM · 1m 12s · PROVIDER_ERROR
                              │  Completed Jan 1, 2026, 12:00 AM · 42s
                              │ RUN CONTENT
                              │  Completed · Jan 1, 2026 · 42s        [Open conversation]
                              │  USER       Summarize the dependency state…
                              │  ASSISTANT  Scheduled review complete.
```

### 20A.3 States

| State | Appearance |
|---|---|
| Selected task | Accent-tinted raised tile with the shared raised shadow and a 2px accent bar on the leading edge, and one `aria-current="true"`. The tint matters in both themes: a plain raised fill is white on white in the light theme |
| Selected run | The same accent tint with the leading bar, one step lighter because the row sits inside a card |
| Running task | Warning-coloured dot in the row plus a `Running / awaiting input` badge |
| Paused task | `Disabled` chip; the row still reports its last outcome |
| Never run | `Not run yet` in the row's outcome line |
| Completed run | Success glyph, status, moment and duration |
| Failed run | Error glyph and the stable error code beside the moment |
| Running run | No duration yet; the status reads as running |
| Empty history | The history card states the task has no runs |
| No transcript | The run content card states the run stored no transcript |
| Read failure | The card reports the failure instead of showing an empty pane |

### 20A.4 Interaction

- Selecting a task moves the page; the previously selected run is released, and
  the first task is selected when none is.
- Selecting a run reads it in place through a bounded session read (60 newest
  messages, 20 000 characters per field) and moves the content card to it.
- The instruction is disclosed on demand and starts collapsed.
- Run now dispatches in the background, selects the run it admitted, and keeps
  the reader on the route.
- The conversation mode decides who owns a run's transcript: `perRun` opens a
  conversation for each run, and `reuse` continues the task's previous one while
  it still exists and still belongs to the same project.
- The task form owns the page while it is open: the task column and the task
  page are not rendered, so the draft never competes with the page it came from.
- An interval task states a count with a minute or hour unit (5 minutes to 24
  hours, stored as minutes, refused outside that range). The value rides along
  with every armed cadence, so switching between a calendar and an interval
  loses neither, and the row reports the span instead of a clock.
- Ownership is derived, so the two windows are visible: the host keeps the newest
  100 runs per task and the page reads at most 200, and a run older than either
  leaves both the task's history and its transcript's `scheduledRun` marker. See
  [data storage](../03-runtime/04-data-storage.md) §4.11.
- Open conversation is the only action that leaves for the chat route. A
  scheduled run's conversation then shows a back row in the chat top bar,
  labelled with the route and, when the row's own origin is known, the task it
  belongs to; returning restores that task and that run, and steps back through
  the navigation history when this route is directly behind the conversation.
- Above 900px the task column sticks below the titlebar band; below it the
  column stacks above the page.
- Motion: colour and chevron transitions only, disabled under
  `prefers-reduced-motion`, including the running dot's pulse.


## 20B. Conversation references

### 20B.1 Purpose

Carry another conversation into a turn without retyping it. The
`pi-desktop://session/<id>` link is the whole interaction: a reader copies it
from the conversation overflow menu and pastes it into a Composer draft (issue
#1324, option B). Copy conversation ID stays the developer-mode identifier.

### 20B.2 Anatomy

```text
Conversation overflow                    Composer draft (unsent)
┌─────────────────────────────┐          ┌──────────────────────────────────┐
│ Pin conversation            │          │ continue from                    │
│ Create branch               │          │ [💬 Conversation · ab12cd34]     │
│ Copy conversation link      │          └──────────────────────────────────┘
│ Delete conversation         │
└─────────────────────────────┘          Sent user message
                                         ┌──────────────────────────────────┐
                                         │ continue from                    │
                                         │ [💬 Conversation · Nightly check]│
                                         └──────────────────────────────────┘
```

### 20B.3 States

| State | Appearance |
|---|---|
| Reference attached | The body link renders as a chat-icon chip named with the catalog's reference label and the referenced conversation's current title; the message shows no second block for it |
| Reference skipped | Nothing is attached; the body link still renders as that chip |
| Another project | Skipped the same way: that transcript is not this turn's context |
| Self-reference | Dropped before any read, so the conversation itself is never a reference |
| Empty referenced conversation | The resolver attaches nothing and the message keeps the link |
| Chip activated | The referenced conversation becomes the active session |

### 20B.4 Interaction

- Copy conversation link writes `pi-desktop://session/<sessionId>` from the
  conversation overflow menu. The durable id is the reference; Copy
  conversation ID still exposes the bare id in developer mode.
- Sending a turn whose draft holds the link attaches a bounded excerpt of the
  referenced conversation: the 40 newest messages, 8 KB per field, 16 KB for
  the whole excerpt, newest last, and the count of earlier messages the bound
  cut. At most four links per message are resolved.
- The excerpt is stored on the message's attachment and quoted to the model as
  one `<session_reference name="…" session="…">` block, so later turns read the
  same reference and re-sending a message that still contains the link
  re-resolves it from that conversation's current content.
- Activating the chip opens the referenced conversation; the reference is a
  link, not a copy of that transcript.
- The chip names the conversation from its current title, so a rename — manual
  or the first-turn summary — follows through to every message that references
  it. The name recorded when the reference was made stays the fallback for a
  conversation this viewer no longer lists, and is the name the quoted block
  keeps for the model.
- The draft shows a pasted link as that chip, and the submitted text still
  carries the link: prose is never rewritten on the wire, and the attached
  excerpt is additive.
- Boundary: only conversations of the same project are read, the current
  conversation is dropped before any read, and a link to another project, an
  unknown id, or a `remote:` identifier stays plaintext rather than becoming a
  reference. A paste cannot make the app read a transcript its reader could not
  open.
- A chip inside a message borrows that message's own face, size and leading, and
  its tile is sized and aligned by that leading so it covers exactly one line of
  message text: the label sits on the line's baseline instead of poking out of
  the composer's compact box. The 11.5px/20px metric is draft-only.
- A conversation reference is an inline run rather than an atomic chip: it breaks
  with the line it sits on, so a reference too wide for the line continues on the
  next line and leaves the line it started on filled. Chromium never fragments a
  `<button>`, so this chip carries the button role and its Enter and Space
  behaviour on an activatable span.
- The chip carries the button role with a catalog-built accessible name and a
  tooltip naming the conversation it opens; it is keyboard-activatable and leaves
  the surrounding selectable message text intact.
- `pi-desktop://` is not yet an operating-system protocol handler; opening a
  link from outside the app is a separate change (issue #1324, option A). This
  section covers the in-app reference.
## 21. Acceptance criteria (all components)

1. All components use semantic color tokens from [07-ui-design-system.md](07-ui-design-system.md) — no raw hex
2. All interactive elements have visible focus rings (2px accent, offset 2px)
3. Layout shell metrics (46px titlebar row, ~275/48 sidebar, 280 context,
   compact composer with 1–7-line draft growth) match spec
4. Chat content band defaults to 760px and is user-resizable; user plates stay compact
5. ToolCallCard shows status, args preview, result preview, duration per [01-ui-ia.md](01-ui-ia.md) §5
6. PermissionCard shows tool name, risk, args, and three action buttons per [03-permission-ux.md](03-permission-ux.md)
7. Composer: Enter sends when Enter-to-send is on; when it is off, Cmd/Ctrl+Enter
   sends and Enter inserts a newline; Shift+Enter always inserts a newline;
   draft grows from one through seven visible lines then scrolls, and the single
   submit slot shows Send for a non-empty draft or an idle/empty draft, and Stop
   only for a running empty draft
8. Composer model × reasoning chip shows the provider/model pair; remains
   available for next-turn configuration during a stream; links to settings
   when unconfigured
9. Command palette opens at z-index 60, traps focus, supports keyboard navigation
10. Empty states always provide an actionable next step, not just a message
11. All components have correct ARIA roles and labels
12. Responsive collapse works at 800px and 640px breakpoints
13. Toasts stack top-center with variant icon + dismiss, auto-dismiss 4s/8s, pause on hover, and announce via `role="status"`/`role="alert"` per §17
14. Session import defaults to source grouping, offers project-path grouping, collapses all groups after scan/group changes, and exposes accessible group disclosure state per §18
15. Imported project paths materialize exactly once in the durable Projects index; path-less imports remain Temporary sessions and no filesystem directory is created
15a. Model-configuration import scans the same local stores independently, never sends secrets to the renderer, skips only equivalent providers (normalized endpoint, API style, and credential), preserves different credentials at one endpoint, and does not copy OAuth/subscription logins per §18.5
16. ProviderStudio shows compact defaults, vendor-account rows with edit/test/delete actions, add/edit dialogs, and AI service cards; secrets never render raw; every action remains keyboard reachable
17. NotificationInbox exposes All/Unread views, exact unread badge semantics,
    row activation, mark-all-read and clear actions; it is keyboard-operable
    and never treats a visible-current or aborted turn as a notification
18. The work panel opens and collapses as an in-flow right column without
    changing native window bounds; its inner divider resizes the panel target
    between 244px and the live budget, and cancelled divider gestures restore the prior
    panel width (ADR 0151)
19. Expanded sidebar session titles, project/group titles, and empty-state copy
    use the 13px compact token while primary sidebar actions remain at 14px


### Native deletion beside composer reference tokens

Deleting text before an inline file reference must not add a blank line or move
the token to the next line. Keep native editing and undo/redo. Before a native
deletion, record the browser's target range and existing BR nodes; after input,
remove a newly created BR only when removing that exact node makes the draft
match the requested deletion. Never trim leading newlines or normalize all BRs.
Remember proven placeholder nodes weakly so native redo cannot restore them.
Explicit line breaks, IME composition, file references, and reference deletion
retain their normal behavior. Native undo of reference deletion restores its file-reference metadata
as well as its DOM, so submission and draft caching retain the path. Deleted
reference history is local to the current draft/workspace and is cleared on send;
pasting a private-use character alone must not restore an attachment. The input owns and disposes the native event listeners.

### Composer empty last line and the draft model

The draft string is the editor's only model: each newline is one break and each
file-reference chip is one private-use character. The break that ends the
editable is Chromium's caret slot for an empty last line — it renders no line of
its own — so a draft newline never ends on it: painting a draft that ends with a
newline, Enter/Shift+Enter, and pasted text ending with a newline all keep one
caret-only break after it. That pairing is what lets the caret stay on the empty
line and the next keystroke land there. The trailing break run is completed
against the value the edit means to produce, so any number of meaningful
trailing newlines survives, and a paste into a newline-terminated draft neither
gains nor loses one. Reading the DOM into the draft, mapping a DOM point to a
draft offset, and placing a draft offset back into the DOM use one walk, so a
break, a chip, or a block wrapper reintroduced by native undo cannot shift
offsets. A point inside a chip's own markup — a click on its label, an assistive
caret, a drag endpoint on its remove button — is that chip's end, because a chip
is one draft character; the points before and after a chip keep their boundary.
The scaffolding break never serializes: submission, draft caching, copy, and
undo see the draft string alone.

Enter is inserted from the keydown handler. Chromium's own paragraph insertion
would create block wrappers the draft model cannot carry, and React does not
deliver that `beforeinput` to the component; the `beforeinput` guard stays as a
fallback for an engine that reports it. Autocomplete acceptance, IME
composition, Enter-to-send, and Alt+Enter steer keep their precedence over the
newline. A single Backspace on an empty line removes the newline that opened it.

### Dialog long-text containment

Extension prompts keep the 420px rename-dialog width. Their heading column
can shrink beside the close button, full source paths wrap within that column,
and unbroken titles, labels, confirmation text and radio options wrap. Content
taller than the viewport scrolls inside the prompt, leaving actions reachable.
Input, selection, submission and dismissal semantics remain unchanged.

Project-delete descriptions and plugin dialog headings/outcomes also wrap long
project or plugin names instead of overflowing their existing widths. Project
instructions, memory and OAuth dialogs retain their existing bounded layouts.

## 22. Browser preview focus

Opening, reusing, or live-reloading the work-panel browser preview never
moves keyboard focus: the composer's caret, selection, and draft stay exactly
where the user left them, and the next keystroke still lands in the composer.
A preview that loads while the user works in the preview's own address bar
returns focus there instead of the composer. Navigating while the user works
inside the preview never pulls focus back out. Pressing or tapping into the
preview hands it focus, and keyboard traversal (Tab / F6) from the shell into
the preview is honored as the user's own move and is never undone. Browser
chrome actions (back, forward, reload, stop) count as the user driving the
preview. Hovering, scrolling, or a load finishing without a focus change move
nothing. In short: programmatic preview work never steals focus; direct user
input always wins and keeps it.
