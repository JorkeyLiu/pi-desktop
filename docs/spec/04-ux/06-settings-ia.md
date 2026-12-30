# 06. Settings Information Architecture

## 1. Settings root (floating window)

Settings opens in the single in-app floating window over chat (Codex electron
behavior), so the app sidebar, chat shell, and work panel stay behind it:

- Switching to a different Settings destination starts the content pane at the
  top, including plugin destinations. Re-selecting the current destination or
  updating settings in place preserves the current scroll position. Global
  search deep links leave an open plugin destination, then scroll to their
  target row before paint. Consuming the search anchor does not reset the pane
  again.
- Settings remains usable when an unrelated startup read fails: a successfully
  loaded settings snapshot is retained independently from the remaining
  bootstrap data. If the settings read itself is unavailable, the content pane
  shows a compact loading/failure state with a retry action instead of an empty
  section.

- Left settings rail only, **252px** while the window sits at its preferred
  1120px width, using the same `sidebar-surface` material as the main sidebar:
  native vibrancy with shared tint/sheen on macOS, opaque `--ds-bg-sidebar` on
  Windows/Linux, and shared optional background imagery. macOS window ancestry
  is transparent; the content pane and the window's own header bar remain
  opaque. Only a nested settings content enter wrapper plays a route animation;
  the scrolling inner pane, rail, and backing never fade or translate. That
  entrance is opacity-only. Settings dialogs and sheets portal to a
  viewport-fixed `#pi-desktop-overlays` host on the document element and cover
  the whole app window, including the rail inside the plate.
- The chat shell is never replaced, so Settings has no "return to the app"
  restoration step: the app sidebar keeps its collapsed/expanded state and no
  sidebar entrance animation or width ramp plays when the window closes. Real
  toggle and automatic collapse/restore transitions on the visible shell still
  animate.
- The window header carries the Settings title and the window's close control
  (`nav.closeSecondaryWindow`) at its trailing edge; that control is the first
  focus stop when Settings opens, so the window never lands on an unfocused
  surface. The rail has no back-to-app action, no pinned footer and no in-page
  **Search settings…** pill; settings destinations are found through the global
  command palette / Settings search only. The rail scrolls when the window is
  too short for every destination.
- The window's own header band is not a native drag region and reserves no
  platform window-control band: the plate is centered and never reaches the
  titlebar, so dragging and minimize/maximize/close stay on the app's native
  chrome outside the window. Controls inside the header are ordinary buttons.
- A compact navigation directory with short, parallel labels and icons, in this
  exact order:
  1. **General / 常规** — Lucide `SlidersHorizontal` (appearance, language, font,
     network, storage, power, Live Voice, keyboard shortcuts)
  2. **Chat / 对话** — Lucide `MessageSquare` (permissions, default behavior,
     command shell)
  3. **Agent / 智能体** — Lucide `UserRound` (primary Agent personas in the 主代理 / Primary Agent view and parallel agents in the 子代理 / Subagent view, switched in-page; user files shadow the builtin)
  4. **Models / 模型** — Lucide `Bot` (providers, default model, image model)
  5. **Instructions / 指令** — Lucide `FileText` (global and project instruction files)
  6. **Skills / 技能** — Lucide `BookOpen` (reusable agent instructions)
  7. **MCP** — Lucide `Server` (agent connections)
  8. **Projects / 项目** — Lucide `Archive` (durable project index)
  9. **Cloud sync / 云同步** — Lucide `CloudDownload` (encrypted portable configuration backup and bidirectional sync; Experimental, all builds)
  10. **Remote Hosts / 远程主机** — Lucide `Globe` (experimental SSH hosts, sessions, and explicit model copy)
  11. **Info / 信息** — Lucide `Info` (versions, logs, updates, developer)
  Icons are decorative (`aria-hidden` via the SVG default) and stay monochrome
  with the rail label; do not reuse refresh/rotate glyphs here. The destination
  formerly labelled **AI** is user-visible as **Chat / 对话**; its internal tab id
  and deep links are unchanged.
- The directory keeps the same flat, ordered index for the global settings
  search. For scanability, the destinations are shown in four titled visual
  clusters: `Preferences` / `偏好` (General), `Agent` / `智能体` (Chat, Agent / 智能体, Models,
  Instructions, Skills, MCP), `Workspace` / `工作区` (Projects), and
  `System` / `系统` (Cloud sync, Remote Hosts, Info; Cloud sync and Remote Hosts
  are Experimental destinations available in all builds). Headings are muted,
  non-interactive labels and use whitespace for separation; no divider lines are
  rendered. These are visual landmarks only, not a second navigation level. The
  rail itself is never filtered in place; narrowing happens in the global search
  dialog.
- **Live Voice** and **keyboard shortcuts** have no rail row. They render inside
  **General** under their own card headings, present in every build with no
  Experimental badge and no developer-mode requirement. Their rows, the idle
  Composer entry, and the global settings search hits remain available to all
  users; voice and keyboard search matches resolve to General, and the image
  model default resolves to Models. The retired `voice` and `shortcuts` tab ids
  resolve to General instead of dead-ending, so deep links, restored sessions,
  and plugin navigation that still name them keep working. General remains the
  only place to enable Live Voice. See the Voice section below.
- **Cloud sync / 云同步** is an Experimental `System` / `系统` destination
  available in development and packaged builds. Its rail row, page, and
  settings-search hits are available in every build, and both the row and page
  title carry `settings.configSync.experimental`. Developer mode does not gate
  it; sync behavior itself is unchanged.
- **Remote Hosts / 远程主机** is an Experimental destination in all builds,
  independent of developer mode. The rail, page and search hits remain available.
  The row and title carry `settings.remoteHosts.experimental`. After pairing,
  each host offers **New project**, reconnect, and remove. New project opens the
  unified Create project dialog with Remote selected and that host preselected;
  selecting an absolute directory creates a locally managed project bound to
  the remote workspace. The inventory does not list or create conversations.
  The Add action row precedes the inventory; SSH installation and existing-host
  pairing open an accessible dialog. Cancel, Escape, backdrop dismissal, and
  successful submission close it and clear the draft, returning focus to its
  trigger. SSH hosts offer eligible-provider
  copy with empty selection and explicit credential-copy consent. Remote chat
  uses Host defaults and never activates local workspaces.
  The narrow MVP supports text, tool/input responses and read-only files/diffs;
  terminal, attachments, local model controls and local plugin/MCP actions are absent.
- Loaded plugin Settings entries may appear only in a final **Extensions** group
  after all core groups. The host owns their ordering, search result, titlebar
  and fallback to General. The rail icon is the destination's host token
  (scenic themes: Lucide `Palette` via `pluginViewIcon`), never plugin markup
  and never a generic Skills book glyph. Their content is a sandboxed plugin
  page measured into the content pane; it never covers the rail or titlebar.
- Main content pane on primary surface with large section title + elevated
  rounded cards of rows. Its content uses the full width available after the
  fixed rail and pane gutters, and resizes continuously with the window.

## 2. Section contents

### General

- **Storage** shows the effective application data path and the reclaimable cache
  size. It is included in settings search. Choose directory uses the native picker;
  confirmation displays both application and browser source paths, the target,
  migration scope and the restart/backup policy. Cancelling has no side effects.
  Accepting locks repeat actions until the app exits through ordered shutdown.
- A separate sandboxed cold-maintenance window shows localized scanning, copying,
  verifying and internal-path relocation stages, file counts, copied/verified bytes
  and determinate progress where known. It does not load plugins or agent services.
  Failure explains that the original profile remains active, then returns to it;
  settings exposes the error and permits retry. A disconnected selected volume
  blocks startup with a recovery explanation instead of silently using empty data.
- **Clear cache** shows a size and requires an inline confirmation describing the
  retained durable data before clearing and restarting. **Delete old backups** is
  separate, lists original paths and warns users to check their plugins and old
  attachments first. Arbitrary plugin-owned absolute references cannot be rewritten
  by the host. Environment-controlled profiles display why maintenance is disabled.
  Confirmation gets keyboard focus, asynchronous errors remain visible, and all
  visible copy is localized. These operations affect only this local installation.
- **Appearance** card:
  - **Theme**: a searchable picker row (same anchored-menu pattern as
    Language). The closed trigger sizes to the current label, capped by the
    settings control column, and shows the current name. The menu pins System,
    Light, and Dark at the top, then lists plugin themes after a divider with a
    "Provided by …" hint. Search matches labels, descriptions, ids, and plugin
    ids. Selection updates `settings.theme`.
  - **Language**: a searchable picker row (not a card grid). The closed trigger
    sizes to the current label, capped by the settings control column, and
    shows the current native name, or Match system. The menu pins Auto at the
    top with the detected language inline (e.g. "Currently 简体中文"), then
    lists the shipped locales — English and 简体中文 — by native name (endonym,
    never translated) with English names for search and sort. Selection updates
    `settings.language`. The picker does not hard-code the option list; adding a
    locale is a catalog plus a registry row. A stored selection for a locale
    that is no longer shipped is presented as its effective language, never as
    a phantom option: `zh-TW` shows 简体中文 and `tr` / `de` / `es` / `fr` /
    `ko` / `pt-BR` show English, with the stored value left untouched
    (ADR 0345).
  - **Font**: a searchable picker row (trigger shows the current family rendered
    in that face) offering the System default and installed system families
    enumerated by Electron main; the app ships no fonts of its own (ADR 0298),
    so there is no bundled group and no license badge, and a stack saved while
    a removed family existed still appears under Saved; selection
    persists as `AppSettings.fontFamily` and applies to the global UI stack
    (`--font-sans`) without a reload; System default clears the override;
    every stack ends in the system-only CJK fallback tier (`PingFang SC`,
    `Hiragino Sans GB`, `Microsoft YaHei`, `sans-serif`);
    long system lists are windowed so only the visible slice is in the DOM
    (bounded font loading) and opening the picker never blocks input
  - **Font size**: Starbucks-style cup presets (Tall / Grande / Venti /
    Trenta) plus a
    percentage slider (80%–150%). Cup labels stay on one line. Selection persists as
    `AppSettings.fontScale` (`1` = product ramp; absent means 1). The
    renderer sets `--font-scale` on the root so every `--text-*` step and
    shared Lucide icon scales in proportion without a reload. Window Zoom
    In/Out/Reset stays independent. The UI never asks for a px value
    (D343 / ADR 0180)
  - **Auto language detection** resolves the OS locale through the main process
    (`app.getLocale()`) rather than the renderer's `navigator.language`; every
    Chinese tag — including `zh-TW`, `zh-Hant`, `zh-HK`, and `zh-MO` — resolves
    to 简体中文 and every other tag to English. The Auto option shows the
    detected language inline (e.g. "Currently 简体中文").
  - native select triggers and their opened option lists use the active theme's
    readable foreground/background pairing on macOS, Windows, and Linux; the
    shared native-select contract applies to every app surface
- **Power** card: two independent opt-in switches. Keep computer awake uses
  `prevent-app-suspension` to block idle system sleep for the lifetime of the
  running desktop app, including between scheduled runs; the display may turn
  off. Prevent screen sleep uses `prevent-display-sleep` to keep the display on.
  Both are off when absent, persist separately as
  `AppSettings.keepAwakeWhileRunning` and `AppSettings.preventScreenSleep`,
  take effect immediately, restore on startup, and release their own blocker
  when disabled or during shutdown. Manual sleep and lid close follow the OS.
- **Network** card:
  - **Proxy**: a segmented control — System, Direct, Custom. System is the
    default and lets Chromium follow the OS proxy; Direct disables the proxy;
    Custom applies one HTTP, HTTPS, or SOCKS5 URL to app-owned outbound
    traffic (model calls, marketplace, updates, model catalog, plugin
    `net.fetch`, and the in-app browser). Workspace Bash and the system
    browser used for OAuth are not rewritten.
  - Custom shows a Proxy URL field (`socks5://127.0.0.1:1080` /
    `http://127.0.0.1:7890`, including `user:pass@` userinfo), a Bypass list
    defaulting to
    `localhost,127.0.0.1,::1,<local>,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16`
    so loopback MCP, local models and every LAN service stay direct, and a Test
    action that issues one Chromium fetch through the draft proxy. Credentialed
    URLs are applied to Chromium through a loopback SOCKS5 relay (issue #490).
    The URL is validated on blur; invalid schemes are rejected.
  - The selection persists as optional `AppSettings.networkProxy`
    (`mode` / `url` / `bypass`). Absent means System. No host protocol or
    storage schema version bump (D340 / ADR 0177).
  - System and Direct keep the `url` and `bypass` the user configured: `mode`
    decides what applies, and the values come back with Custom instead of the
    built-in `socks5://127.0.0.1:1080` (issue #1541). Nothing applies them
    while another mode is selected.
  - **Relaxed network mode**: one switch persisting as
    `AppSettings.networkPolicy.mode` (`relaxed` | `strict`), **on by default**.
    When it is on, an endpoint the user typed themselves — a model base URL, an
    MCP server, a git remote — may be a loopback or LAN address,
    may use plain `http`, and a transparent proxy's fake-IP answers are
    tolerated. Off returns those endpoints to the public-HTTPS-only boundary.
    The first plaintext hop to such an endpoint shows one informational notice.
    The per-surface acknowledgements this replaced (`networkProxy.allowFakeIp`,
    `configSync.allowInsecureHttp`) are gone (ADR 0304).
- Platform-specific **Close behavior** remains in General because it changes
  application-window behavior rather than agent behavior.
- File-open target, menu-bar behavior, and bottom-panel behavior are not
  rendered until their host-backed settings schemas and runtime effects exist.
- The **Live Voice** card and the **Keyboard shortcuts** card render here instead
  of owning rail rows of their own; each keeps its own card heading and keeps
  its behavior, persistence, and plugin-facing semantics unchanged. Their rows
  are indexed by settings search under General, and the retired `voice` /
  `shortcuts` tab ids resolve here.

### Cloud sync

- **Status first**: saved devices show current state, destination, last success
  and manual run above settings. Pause and inline password unlock remain
  reachable without expanding connection settings; errors, manual progress and
  pending activation are never hidden behind a disclosure.
- **Connection**: initial setup exposes endpoint, private bucket, access key
  ID, secret key and vault password. Mode uses the shared settings picker;
  automatic runs use `SettingsToggle`. Advanced settings (region, object
  prefix, addressing, device label and optional session token) start collapsed
  with unchanged defaults. Saved connections reopen collapsed, while unfinished
  drafts reopen for editing. Test and Save remain together at the form footer.
  Connection testing requires reliable conditional writes; no fallback exists.
- **Portable configuration**: a disclosure inside the same connection form
  allows category selection before initial setup and later edits. Supported
  categories are selected by default; credentials and memory remain explicit
  opt-ins, with the credential warning shown when selected. All checkboxes use
  the styled shared `Checkbox`, including disabled and mixed states.
- **Secondary tools**: history/restore, preview, mappings and security/connection
  maintenance start collapsed. Expanding does not perform a sync, save, or reset
  entered values. The preview retains its complete counts.
- **Safety**: exported secrets and vault keys are never returned to the page.
  Connection secrets exist only in transient password controls. Imported
  executable/security-sensitive content keeps local approval and mapping.
  Public HTTP and redirects are rejected; LAN HTTP follows the shared Host
  network policy, not a page-specific checkbox. Disconnect preserves local
  configuration and remote objects. Only the new S3 format is supported;
  there is no legacy-data detection, migration or compatibility notice.
- **State and recovery**: show distinct configured, locked, syncing, offline,
  unsupported-server, conflict, awaiting-activation, paused, and error states.
  Users can sync now, unlock, pause this device, approve/reject staged items,
  and disconnect. The page does not imply convergence from an old successful
  run while a pending state remains.
- **Fast revisit and drafts**: cache redacted status/history and typed,
  non-sensitive connection choices. S3 uses a versioned draft key; old drafts
  are ignored. Secret keys, session tokens and vault passwords never enter
  renderer persistence. Blank credentials reuse Host storage only for the exact
  same connection; an explicit token-clear checkbox and new secret replacement
  can clear the saved session token. Connection/mode changes invalidate history,
  including late responses from the previous connection.
- **History and restore**: show the latest 30 revisions for the saved mode and
  disclose indefinite object retention without automatic cloud cleanup. Sync
  restore confirms immediate propagation; backup restore confirms local-only
  application and permits the current backup. Unsaved mode edits do not change
  these semantics. Both retain local recovery and approval requirements.
  Password changes are key rewrapping, not revocation of unlocked devices.

### Chat (`ai` tab)
The destination keeps the internal `ai` tab id and deep links, but it is
user-visible as **Chat / 对话**. It owns the agent's permission mode, default
operating behavior, and composer defaults below.
- **Permissions** card: the global permission-mode control
  (ask / accept-edits / auto) that governs how autonomously the agent acts.
  The control is a menu select on the shared anchored-menu surface rather than
  a platform-drawn `<select>` popup, so every Settings picker opens the same
  way. The closed trigger sizes to the current label, capped by the settings
  control column.
- **Defaults** card: the host-backed default primary Agent (`defaultAgentId`, resolved through the catalog with the builtin primary Agent — canonical id `default`, actual name `Default` — as fallback),
  command shell selection, Link open destination, context usage display
  (remaining or used), thinking display mode, Enter-to-send control, the
  **Message while the agent is running** row (`sendWhileRunningMode`), the
  infinite provider retry switch, and the large text paste threshold.
  Send immediately is the default and delivers the message into the turn that
  is already running; Queue is the opt-in that waits for it to finish. A send
  that cannot steer — no running turn, no reported turn id, or a session whose
  capability model forbids steering — falls back to the queue instead of being
  dropped. An unknown steering failure also keeps the draft rather than risking
  a duplicate. The retry switch is off by default and explains that
  network/transient provider failures keep retrying until
  success; Stop still cancels the turn and the setting may continue API usage
  while enabled. Link open destination uses the Work panel browser by default
  and routes chat, transcript, and plugin HTTP(S) clicks to the system
  browser when set to Default OS browser. Plugin/settings clicks that want
  the work panel return to chat first so the dock is visible, without
  recording a navigation hop; a missing session falls back to the OS
  browser. Workspace HTML preview, BrowserPreview, OAuth, and Feedback
  keep their existing destinations. Context
  usage display controls whether the composer toolbar context ring and its
  popover lead with the remaining or the used capacity figure; the default
  is remaining. The threshold controls when a text-only paste becomes a
  temporary session-scratch file; it defaults to 600 characters and accepts
  integer values from 1 through 1,000,000.
  The default-Agent row shows the builtin primary Agent — canonical id
  `default`, actual name `Default`, localized as Default / 默认 / 預設 — while
  a user definition, including a user `default.md` that overrides that id,
  keeps the name the user gave it.
  Choosing a different default is an explicit change: it clears the
  composer's remembered global and per-project picks, so future drafts and
  new sessions follow the configured default instead of being shadowed by
  older choices. Existing sessions keep their own stored Agent.
- Composer text actions are contributed by explicitly installed plugins and
  appear only while their plugin is enabled and its `composer.transform`
  permission is granted. The host does not include a prompt-enhancement card or
  install the standalone `pi.prompt-enhancement` plugin by default. Plugin-owned
  settings are edited on the Plugins page; the one-time migration of legacy
  prompt-enhancement preferences is specified in
  `04-ux/12-prompt-enhancement.md`.
- **Thinking display mode** uses a menu select with Detailed (default) and
  Compact. Both modes use one whole-process disclosure. Detailed starts the
  process open, keeps reasoning visible, opens the active multi-item activity
  group, and closes an untouched group when it completes; Compact starts the
  process and groups closed, keeps tool/search payloads closed, shows only an
  active thinking indicator, and hides finished reasoning. Singleton activity
  uses its item disclosure directly in either mode. The global preference
  persists as `thinkingDisplayMode` in host-owned settings; missing values use
  Detailed. It affects presentation only, not model reasoning configuration,
  and explicit disclosure choices are retained for the mounted session pane.
  Settings search indexes the row and both mode names.
- The **Command shell** row in Defaults uses the host-discovered catalog of native
  PowerShell 5.1, PowerShell 7, cmd, Git Bash, and Bash with IDs
  `windows-powershell`, `windows-pwsh`, `cmd`, `git-bash`, and
  `bash` where supported. The selected `defaultCommandShell` persists across
  restart; writes reject unavailable or wrong-platform IDs. If a persisted
  choice later becomes unavailable, the first available platform shell is used
  and the fallback state is shown. When the selected shell is available, the
  selector is the only configured-state indicator; status text is reserved for
  the default, fallback, and no-effective-shell cases. A Bash turn verifies its
  pinned ID/dialect before execution. The row renders the same menu select as
  the Permissions card and the Appearance pickers.
- Context management has **no card and no controls** (D200 / ADR 0061, kept by
  D203 / ADR 0064). Automatic protection is always on and its budgets and
  retention limits are derived from the active model's window, so there is
  nothing a user could tune from here — the reference implementation does not
  expose these values either. Settings search indexes no compaction keys.
  Manual `/compact` remains available from the command palette for an idle
  session; the transcript shows where each compaction happened and the context
  usage inspector shows whether a checkpoint is installed.
Speech bindings (`AppSettings.speech`) are **not a Settings surface** (ADR
0291). The host keeps the speech capability and the `speech/*` IPC for plugins
and for bindings that are already stored, but nothing here picks a
transcription or speech provider, protocol, model, or voice, and search indexes
no speech keys.

Token usage is **not a Settings destination** (D335 / ADR 0173). Completed-turn
history stays host-owned (`session.endTurn.usage`, `stats.getTokenUsageHistory`).
The user-facing dashboard is marketplace plugin `pi.token-insights`, opened from
the command palette (`usage`, `tokens`, `用量`). Settings search does not index
a usage tab.

### Agent / 智能体

The 智能体 entry is one rail destination holding two peer views behind an
in-page segmented/tab switch — 主代理 / Primary Agent and 子代理 / Subagent —
not a further navigation level (D670 / ADR 0343).

The 主代理 view owns the primary-Agent catalog. It lists the resolved
catalog in builtin / global / project groups: the builtin primary Agent
(canonical id `default`, actual name `Default`, marked as the product default
prompt) plus every adopted user file with its display label — `name` when the
document states one, otherwise its id — scope badge (global `~/.agents/agents` or project
`<project>/.agents/agents`), description, and source file path. Each row
carries an availability switch, Edit, plus a row menu with a shared
`Show in folder` action, a scope move, and Delete; nothing on the view
previews or edits another definition's prompt without opening its sheet.
Project entries shadow global ones by id, user entries shadow the builtin by
id, and a file that is not adoptable is skipped silently instead of being
reported as a configuration error.
- Availability is capability state, not document frontmatter. A global row
  toggles this project's override when a project is selected and otherwise the
  global default; a project row toggles its own record. A disabled definition
  stays visible and dimmed in Settings but leaves the composer picker and
  launch selection, without rewriting the saved default or an active run; a
  failed request restores the previous switch state. The builtin default is
  always enabled. An overridden global row shows `Overridden for this project`
  and a `Restore inheritance` action that clears only this project's override.
- Row menus use the shared capability copy: `Show in folder`,
  `Move to project…`, `Move to Global`, and an armed `Delete` /
  `Click again to delete`. A move carries the stored availability to the
  destination and refuses a same-scope id collision instead of overwriting a
  file.
- Identity is the document's frontmatter `id`, never the file name and never
  the display name. A definition is adopted only when its document states a
  valid, explicit `id` and a persona prompt body; the Markdown file name is
  arbitrary and OS-valid. External documents that state no id, an invalid or
  reserved id, a repeated same-scope id, or no prompt are skipped silently:
  they are user documents, not application configuration, so the view raises
  no configuration error and offers no adoption prompt. Scanning is read-only.
- Create/edit/remove user definitions from this view. The create and edit
  sheet renders fields as Name, ID, Description, Body on one shared settings
  field shell; the create sheet also offers global/project scope and the edit
  sheet shows the stored scope. `ID` is required and is the only identity;
  `Name` is optional, and a document without a name keeps that field absent.
  The host writes the selected scope directory
  (no caller-supplied path outside it is written), caps each file at 32 KiB
  and the catalog at 64 adopted definitions, and rejects symlinks.
- `ID` is the identity, so editing it changes which persona a session
  resolves; the file is not renamed and stored session, scheduled-task, and
  default references are not rewritten, so a reference to the old id falls
  back to the builtin persona. A save whose id is already stated by another
  adopted document in the same scope is refused with an inline error on the
  sheet, while the definition's own original file never counts as that
  duplicate. Ids are never auto-suffixed. A create writes `<id>.md`; when
  that path is already occupied by an unrelated file the physical name may
  take a safe suffix instead of overwriting it, and the document `id` still
  keeps the requested value.
- `ID` and `Name` suggest each other in the create sheet, in both directions,
  only while the other field is still untouched by the user: a typed
  `code-reviewer` proposes Name `Code Reviewer`, and a typed `Code Reviewer`
  proposes id `code-reviewer`, each stopping once its peer was edited by hand.
  A programmatic change never counts as a manual edit, loading an existing
  document never generates a value, clearing a field by hand counts as that
  edit, and a save never generates, fills, or persists a suggestion the user
  did not accept.
- External documents are editable from the view after the user opens the
  sheet, edits, and saves; nothing is rewritten on load or scan. A save
  writes the document's original path and rewrites only `description` and the
  body plus `name` when the user entered one, preserving unknown frontmatter
  fields, comments, order, and quoting, and never adds a `name` the user left
  empty. An edit never renames the file. Reveal in folder is available for
  every user definition, including one created in this view.
- Scope is explicit in both directions. A create chooses global or project;
  an edit or delete writes the stored record's own scope and the project
  captured when the sheet opened, so a project switch during an edit never
  retargets the write and a same-id definition in the other scope is left
  untouched. With no project selected the project scope is unavailable rather
  than silently defaulted.
- A host validation failure is reported in localized copy as feedback for
  the save the user requested; a write that returns no record and a delete
  the host refused are failures, never completed actions.
- The view exposes no tools, model, permission, or thinking controls: those
  stay in the composer runtime controls and the Chat Defaults card.
  Subagent tool/model/scope configuration stays independent on the 子代理
  view (§ Agent capability destinations).
- The Chat Defaults card's default-primary-Agent row reads the explicit
  global catalog — builtin plus global definitions only, even while a project
  is open — and shows the identity the launch resolves: until the read answers
  the stored id stands, and afterwards an id no available definition answers
  (removed, deleted, or switched off) reads as the builtin default instead of a
  raw orphan id. The composer's primary-Agent picker reads the catalog for the
  session's project, and both it and the session hover card apply that same
  resolution — a fallback shows the builtin persona the launch runs, which
  never rewrites the stored preference.

### Live Voice (inside General)

- Live Voice has no rail row; its enablement and provider bindings render inside
  **General** under their own card heading. It is reachable in every build
  without developer mode, and the retired `voice` tab id resolves to General so
  existing deep links and plugin navigation still arrive at it. Its enable card
  keeps the explanation behind the heading's help mark and the Model
  configuration link on the card's heading line, so no control floats between
  the rows.
  Disabled
  Live Voice has no Composer voice or work icon; enabling it reveals one
  preparation entry, never auto-starts a call, and never grants work access.
- Bind an existing compatible provider account, choose the exact next-call
  binding, and configure its model, voice, and explicit Realtime profile where
  applicable. An account card with nothing bound shows only its picker: the
  next-call, model, voice, and profile rows appear with the binding instead of
  rendering as empty disabled controls. Readiness describes that selected
  binding, not whether any other configured provider is ready. Credentials
  remain in the existing Host/Main systems and are not shown or copied into the
  renderer.
- Provider-binding edits remain locked while that binding is active. Turning
  Live Voice off ends the call, but the global compact call bar remains visible
  through Main termination and renderer media cleanup, including while Settings
  replaces the chat shell. An unconfirmed release keeps its error visible and
  suppresses another Start until the app is restarted.
- Work authorization belongs to an explicit opt-in and target in next-call
  preparation, not to the Settings enable switch. Context sharing is a separate
  unchecked, transient next-call choice. Settings copy distinguishes the
  default voice-only call from explicitly authorized work requests.
- Legacy Dictation and Host Speech settings remain hidden and their stored
  values retain their meaning. No new persisted preference, IPC, provider
  fallback, or permission rule is introduced. See
  [Live Voice](../03-runtime/live-voice.md) and
  [Live Work](../03-runtime/live-work-session.md).

### Keyboard shortcuts (inside General)
The retired `shortcuts` tab id resolves to General, which renders the keyboard
shortcuts card. There is no rail row of its own.
- **Keyboard shortcuts** card:
  - lists navigation, agent, and window actions from one shared shortcut map
  - renders platform-native modifier labels (`⌘` on macOS, `Ctrl` on
    Windows/Linux) and the platform-specific full-screen default
  - clicking a binding records the next modifier chord or `F1`–`F12`; `Escape`
    cancels recording
  - each binding can be explicitly set to `Unbound`; the disabled state remains
    editable and is distinct from restoring the default
  - duplicate application bindings and operating-system/editor-reserved chords
    are rejected with an inline error; an unbound action never participates in
    conflict checks
  - each override can be restored independently and all overrides can be
    restored together; an individual reset rejects a default already used by
    another action, preserving both mappings and showing the same conflict error
  - overrides persist in optional `AppSettings.keybindings`; a missing entry
    uses the platform default, a valid string uses the custom binding, and
    `null` disables the action. macOS native-menu accelerators and
    renderer-owned shortcuts update from the same map
  - the plugin launcher defaults to `Option + Space` on macOS and `Alt + Space`
    on Windows/Linux; its native global registration follows the same override.
    An unbound launcher disables Electron registration, the Windows host hook,
    and the focused-window fallback
  - the window-visibility row is one toggle on `Alt + Shift + W`: it hides a
    visible, focused window to the tray and brings a hidden or minimized window
    back. It is the only window key — the retired `Cmd/Ctrl + Shift + W` summon
    row is gone — and it avoids `Cmd/Ctrl + W` because macOS spends that chord
    on its own close-window command; a stored `closeWindow`/`summonWindow`
    override is folded into it when the map is read (D438, D439)

### Model configuration (`agent` tab)
- The model configuration page groups its sections in this order: **AI
  services** (including model-catalog status and refresh), **Jev**, then the
  image-generation model selector. The sections use one consistent vertical
  spacing rhythm.
- **Defaults** card: a compact settings row shows the provider name and exact
  model ID beneath the Default model label. A quiet Change action opens the
  picker without duplicating the current value. The picker groups model-level
  options by provider, marks the exact current entry, and keeps its searchable
  list bounded. Account labels are not appended to model IDs. Global operating
  mode, command shell, and Enter-to-send are owned by the Chat destination.
- **Vendor accounts** card (D237/D240), between Defaults and Providers:
  - the card lists accounts, not vendors: one row per local OAuth provider row,
    including multiple rows for the same vendor. Its list surface uses the same
    single-level panel and row structure as AI services. The whole section is
    hidden when the runtime catalog offers no OAuth vendor
  - a primary Add account action in the card header opens every OAuth-capable
    vendor; existing accounts do not remove or disable that vendor from the
    picker, so the same vendor can be added again for a different account
  - an account row shows the vendor name, a Subscription badge where the access
    is plan-backed, a Connected or Needs sign-in badge, and the account label.
    Duplicate accounts receive a stable account number in the row; the default
    model remains available in Defaults and the account editor
  - picking a vendor opens a single dialog that renders whatever the flow asks
    for — an opened browser with a copyable link, a device code, a choice, or a
    text field — with a cancel action that aborts the local callback server or
    the polling loop. Plain text prompts submit their trimmed value, including
    an empty string when the vendor defines it as the default (for example,
    GitHub Copilot's blank Enterprise URL means github.com).
  - Remove account is a destructive, two-step action. It deletes that account's
    OAuth credential and provider row, clears or repairs the global default when
    needed, and leaves other accounts from the same vendor untouched
  - Edit account opens a dialog carrying the account label plus the same
    two-pane model picker the AI service dialog uses (D270): the account's
    discovered/entitled models on the left, the chosen bindings on the right
    with per-model context window, max output, and seven thinking-level chips
    behind the Advanced disclosure, so model selection is identical for both
    credential kinds. Published levels seed known models; explicit selections
    remain user-owned. The account has no API key field and discovery
    resolves the stored OAuth login instead. Saving updates the OAuth provider
    row and keeps the global default model in sync when that account is selected
  - Test connection resolves the account's OAuth authorization and reports a
    transient success or failure without probing the provider with an API key
  - At viewport widths up to 940px, both provider and vendor-account model
    panes stack without shrinking to the remaining dialog height. Each model
    list scrolls within its bounded tray; the dialog body scrolls to reach
    either tray. Short, wide windows retain the side-by-side layout.
- **Providers** studio:
  - OpenAI-compatible and custom-service add-provider dialog (opened from Add
    provider / empty-state CTA)
  - provider cards with host, first configured model, secret status,
    and test / make-default / delete actions
  - Add account and Add provider use the same primary button treatment
  - Add Service groups unconfigured API-key providers declared by loaded
    plugins under each contribution's optional custom category. The category
    defaults to the plugin name and supports English and Simplified Chinese.
    Tiles show only the provider name; a one-sentence introduction appears on
    hover or keyboard focus. Search also matches category, plugin, endpoint,
    and model IDs. A selection opens the Host-owned API-key form; after saving,
    that provider remains in the service list and leaves the chooser.
  - the add/edit dialog configures connection identity (name, endpoint, API
    style, and authentication). Custom endpoints default to API-key mode and
    offer a **No API key required** checkbox; choosing it stores `authKind:
    "none"` and removes any saved API key when editing. Named service presets
    continue to use API-key authentication. The dialog shrinks to the overlay
    on a narrow window, and a
    focused credential field keeps its 2px accent ring inside the dialog
    instead of clipping against the scrolling body. It then selects one or
    more models from a searchable multi-select catalog. The discovered-list
    header has a checkbox that selects or clears every currently visible row,
    including when a search filter is narrowing the list, and a Fetch list
    action that re-probes the service immediately. Each selected model has an independent, compact
    configuration row for context window, max output, supported thinking
    levels, and the default thinking level. The row keeps the model ID,
    source, capabilities, and token limits visible at a glance in one shared
    compact form that keeps neighbouring windows apart (`1.05M · 128K`), and
    expands in place for edits. The expanded body is a compact sheet, not a stacked
    form dump: 2xs labels, dense numeric fields without native spinners, the
    alias hint as a title tooltip rather than a paragraph, the default
    thinking selector on the thinking label row, and the functional switches
    grouped as Model usage and Request options. The first row starts expanded so the form remains
    discoverable; additional rows stay collapsed to keep large model sets
    scannable. The bundled models.dev release snapshot pre-fills known rows; custom IDs
    absent from it use the runtime generic values. The portaled
    option list can scroll without dismissing the picker; scrolling an
    outside settings container dismisses it before the trigger can become
    detached. Search results keep a dedicated no-match state instead of
    reusing the search placeholder.
  - the context-window field states its provenance: while the number still
    follows the published models.dev limit, a faint hint under the input says so
    (`settings.contextWindowCatalogHint`), and the first edit — the preset
    ladder or the numeric input — pins the value to the user, which removes the
    hint. A value the user pinned is never replaced by a catalog refresh; an
    unpublished model shows no hint because there is nothing to follow.
  - attachment capability metadata is no longer editable in model management.
    An attached image always travels, so no switch may imply it is blocked
    (D664 / ADR 0334); a PDF attachment is a file reference either way, so there
    is no sending gate for it either. The stored `supportsImages` /
    `supportsDocuments` values on existing bindings stay accepted, exported and
    imported for backward compatibility, but the model sheet neither shows nor
    writes them, and catalog/discovery capability collection is unchanged.
  - the switches that do configure behavior are grouped by what they change:
    **Model usage** holds the image-generation role (set / selected as image
    model) and **Available for AI delegation** (`availableForSubagents`);
    **Request options** holds **Native web search**, still offered only on a
    wire that can carry the provider-hosted tool, and still explained by its
    disabled reason on a wire that cannot. Thinking protocol, levels, and the
    default selector keep their existing block above those groups.
  - model discovery is debounced after a valid endpoint, key, or API style
    change, including no-auth/local endpoints; named add-path discovery waits
    for an API key (editing reuses the stored secret) and does not mark
    loading until the debounce fires; the picker remains usable with
    free-form custom model IDs when discovery is unavailable
  - thinking chips always render the seven canonical levels in canonical order.
    Published levels seed known-model bindings, while a row with no published
    reasoning shows all chips unselected with a concise manual-override hint.
    This lets a compatible proxy or newly released model be enabled explicitly;
    the saved binding, not the catalog, owns the effective selection. A row the
    catalog does not describe — a hand-typed ID, a vendor-account model, or an
    endpoint that went quiet — still keeps its stored selections, so discovery
    being unavailable can never erase configuration.
    The label, optional hint, and default selector sit on one row above one
    compact grouped control that spans the pane; the seven options share the
    width equally and wrap only when the pane is narrow.
    Removing the current default falls back to the first enabled level; no
    enabled levels disable the default selector and show the model's
    manual-override hint
  - a new dialog starts with only **Service**. Named endpoints from
    models.dev (OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, xAI,
    Mistral, Together, Fireworks, OpenCode Go, Z.AI, DeepSeek, Qwen/DashScope,
    Moonshot/Kimi, Zhipu, SiliconFlow, Volcengine Ark, MiniMax,
    MiniMax (OpenAI), Xiaomi, Kimi
    For Coding) then show Service + API key, with the published host as a
    one-line summary. Custom endpoint then shows Service, Name beside Base URL,
    and API key beside API format in three explicit rows so each input keeps a
    stable alignment as the form changes. The custom Base URL field accepts
    only http(s) service base URLs and trims pasted operation paths such as `/models`,
    `/messages`, `/chat/completions`, or `/responses` when the field loses
    focus. The placeholder is enough — no helper paragraph under the URL.
    Invalid URLs show an inline error and block discovery and save. A failed
    model-list probe reports one classified sentence through the app toast and
    leaves a one-line “no list” label in the empty pane, or the rows in place
    above it; raw HTTP/JSON dumps are shown in neither. A settled probe —
    connected, catalog, or refused — is announced once instead of holding a
    status row under the key.
    Named display names and optional custom headers stay behind Advanced settings.
    The dialog header's upper-right actions include an explicit Advanced settings
    button that opens a separate compact modal, keeping the main form focused on
    the endpoint and model panes. The modal uses the header close action only;
    it does not render a footer action row. The modal offers common presets including a
    ready-to-use User-Agent, copies the same normalized header record used for
    persistence as pretty-printed JSON (blank names omitted, last write wins),
    and imports either a direct JSON header map or
    `{ "headers": { ... } }`; imported keys merge case-insensitively without
    duplicating existing rows. The editor keeps at most five header rows visible
    and scrolls internally for additional rows. Empty headers keep adapter
    defaults.
    Service is a searchable anchored menu of vendors (filter by localized
    name, vendor key, alias, or host), not a native select, region grouping,
    stepper, or vendor-card grid. Saved named rows store the models.dev `vendorKey` and
    the preset `apiStyle` (Chat Completions, Responses, Anthropic, Gemini, or
    `opencode_go`).
    A saved row carrying an unknown or legacy API style remains editable; the
    form shows the Chat Completions fallback and can repair the value on save.
  - helper copy stays out of the model cards; labels, status badges, and the
    empty/error state carry the necessary context without explanatory
    paragraphs
  - empty state with primary add action
  - API keys are never shown raw after save
  - vendor-account rows are not rendered in the AI services list; a connected
    vendor account can still be selected in Defaults and is managed only in the
    Vendor accounts card
  - the Providers section header has an **Import from other tools** action.
    Its inline panel scans only after the user starts a scan, groups local
    provider drafts by source, and never renders raw credentials. Stored API
    keys are written to the host secret store; subscription/OAuth logins are
    not imported. Re-importing an equivalent provider is skipped.

The permission-mode selector remains available in the composer for every
session regardless of the selected primary Agent. It governs the one open
harness: Ask and Accept edits prompt for gated tools, while Auto may run a
mutating Bash command without confirmation. The Chat Defaults card describes
no mode-specific behavior; personas steer behavior only and never change
the permission model.

### Jev classifier

- Keep Jev out of the chat provider/model list: it is a TypeSafe structured
  classifier, not a conversation model, and it owns no provider row.
- Offer it from **Add service**, in its own Classifiers group, on the add path
  only: changing an existing row's service never turns it into a classifier.
  The tile carries the TypeSafe address the key is spent on.
- Adding Jev is one action with two steps: check the key against TypeSafe, then
  store it and turn the classifier on. Nothing is written when the check fails,
  and closing the dialog while the check is still running cancels the whole
  action, so an enabled Jev always has a key the Agent can spend and an
  abandoned dialog never leaves a credential behind. The credential is a
  TypeSafe API key; this integration has no OAuth path.
- The model configuration page shows the Jev card only once Jev has been added:
  an install without it has nothing there to configure, and adding stays in the
  service chooser. The card carries the stored-key state, the enablement
  switch and the actions that replace or remove the key; removing the key
  takes the switch down first, then the card. The key itself is entered only
  in the service dialog, which is also where it is checked. It stays in Host
  secure storage; the renderer only learns whether one exists. Keep the card
  free of persistent explanatory paragraphs: its heading help icon provides
  integration and data-handling details, while the switch help icon explains
  when the tool is offered. The setup form keeps the privacy notice visible
  before a key is stored.
- The tool is on demand and is offered to the single open harness whenever it
  is enabled with a stored key (D670 / ADR 0343: no Plan/Goal mode gating).
  Removing the key turns Jev off first, then deletes it.

### Agent capability surfaces (Skills / MCP / Subagent view)

Under ADR 0354 there is no separate subagent surface: every agent —
builtins `default`/`general` and user definitions alike — renders in the
one Agents view over the unified catalog, with the organization shown as a
separate single-parent forest view. Any enabled agent is directly
launchable; delegation candidacy is a runtime derivation from the forest,
not a per-row property.

Skills and MCP servers remain independent destinations under the Agent group;
user-owned subagents render as the 子代理 / Subagent peer view inside the
single 智能体 / Agent entry (§ Agent / 智能体). All three share a
capability-management visual system while preserving their different data
ownership:

- Each capability page starts with a quiet, page-specific description and a
  short scope note on one shared line rather than a decorative hero or alert.
  Light and dark themes use the shared Settings surface, typography, borders,
  and semantic tokens; capability pages do not introduce a separate color
  system.
 - Each page is one workbench, not a stack of per-level sections (D257): a
   single toolbar above a single elevated panel. The toolbar carries the level
   filter as a segmented control with live counts (All / Global / Project), one
   search field with a clear affordance, the selected-project picker, and the
   page's primary actions right-aligned. The Agents page carries the same
   level filter and project picker; its organization view is project-independent
   (the forest is global) and never queries with a project path.
   Skills is the exception: it carries no level filter — its project picker
   is always shown and the panel is one flattened list (see the Skills
   bullet below).
  The panel uses level in-panel groups — **Built-in** (the shipped
  definitions `default` and `general`), **Global** (`~/.agents/agents`,
  user-owned), and **Project** (`<project>/.agents/agents`). A project or
  global document shadows a builtin with the same `id` at its scope; a
  disabled shadowing document does not silently resurrect a different
  definition for direct launch — enablement resolves through the primary
  provenance (`enabled`/`enabledSource`/`globalEnabled`). Built-in rows
  carry a source badge, **Copy as mine** (opens the create sheet pre-filled from
  that definition), and the same
  enablement switch a user row has (D202 activation, ADR 0270): turning one off
- The level filter narrows which groups the panel renders; it never hides the
  toolbar or moves the actions. New capabilities are created at the level the
  filter points at — Global under All or Global, Project under Project — and
  the primary action's tooltip names that destination so the choice is never
  implicit. Choosing Project without a selected project reports that instead
  of failing silently.
- Skills renders one flattened list — builtins, the global group, and the
  selected project's group — with the project picker always in the toolbar
  and no level filter or management mode. The picker supplies the override
  context for the global rows' switches and the project group's scope;
  project rows toggle their own records. Creating a skill opens the editor
  at Global (the default) with a Global / Project selector matching the
  Agents sheet: Project is disabled (with the reason noted in the sheet)
  when the snapshot names no project, so creating without a project is
  always an intentional Global save, and the sheet names the exact
  destination it will write. The project is snapshotted when the sheet
  opens, so switching workspace or picker behind an open sheet never
  retargets a create, a project-level edit, its Reveal, or a save that is
  already in flight — that save still reports its result, closes only its
  own sheet, and refreshes the now-current list. Enabled is a separate
  labeled control that only changes whether the skill starts active.
  Editing shows no selector: the document's own level stays as written,
  and a global skill is read as its global record, so Enabled starts at
  the global default — never at a per-project override — and a body-only
  save cannot overwrite the global default with an override value. Group import buttons stay with their level
  groups: the global group's file and folder imports land in Global, and
  the project group's land in the selected project.
- Inside the panel, each level is a group header row — level name, resolved
  `.agents` path in mono, localized count — followed by its rows. Lists flow
  at natural page height like every other Settings surface; the page scrolls
  as one document instead of nesting fixed-height scroll wells.
- Rows follow the provider-row rhythm: a quiet muted icon, name, a level badge
  plus any source/transport badges, single-line description, optional mono meta
  (MCP target, subagent tool grant), then the row actions. Every row carries
  its own level badge so a row scrolled away from its group header still says
  where it lives. MCP expresses connection state only through a small status
  dot inside the state badge — the only color on an otherwise monochrome row.
  Disabled rows dim their icon and copy while keeping the switch fully legible.
- Row actions are Edit, an overflow menu, and the enablement switch. Edit and
  the overflow menu stay quiet until the row is hovered, focused, or has its
  menu open; the switch is always visible because enablement is the state the
  list is read for. Without hover the quiet actions are always shown. The
  overflow menu holds the level-aware destructive, move, and out-of-app
  actions — Reveal and Remove for skills and subagents, Test connection and
  Remove for MCP, and Move to Global / Move into <project> on MCP and Skill
  rows — and Remove arms on first press, relabels to ask for confirmation,
   and disarms on its own if the menu is dismissed or left alone. The move
   direction follows the row's own level: a global row offers Move into the
   project named by the page toolbar's project picker, and a project row offers
   Move to Global. With no project selected the Move into <project> item is not
   offered and the project group asks for a project selection instead, so a
   capability is never sent to an unnamed project. On Skills a global
   skill's Move opens an explicit destination dialog where the user picks
   the project — never a hidden workspace project — while a project skill's
   Move to Global stays a direct menu action. Global rows keep their full
   controls in the flattened list; their switches write per-project
   overrides against the picker's project (see below).
 - On Skills, when a project is selected a global row's switch writes only
   that project's override — it never edits the global default; with no
   project selected it writes the global default itself. The flattened list
   shows no inherited/overridden provenance badge and offers no Restore
   action: toggling a global row back to the global value prunes the stored
   override host-side. Provenance is read from the host's stored override
   state (`enabledSource`), never inferred from matching booleans.
- Skill and primary-Agent sheets share the settings field shell: skills render
  Name, Description, Body with no ID control, while Agents render Name, ID,
  Description, Body. Both descriptions are two-row multiline controls with the
  same 68px compact textarea metric; body keeps its own row count and class.
  Row menus use one generic capability vocabulary for reveal, move, and the
  armed delete across both surfaces, and each user definition can be revealed
  whether it was created in Settings or came from an external document.
- The MCP editor's optional connection timeout accepts 1–600 seconds. A blank
  value clears the server override and restores the default; saving a changed
  timeout refreshes that server's live connection.
- Skeleton rows appear on first paint only. A later refresh keeps the rows it
  already has and dims the list instead, announcing the refresh to assistive
  technology, so toggling a switch never replaces the list with skeletons.
  Enablement flips locally first and reverts only if the host refuses, and
  busy state is scoped to the row that is working — one pending request never
  disables the rest of the page. Empty states are quiet centered
  glyph-and-copy blocks inside the panel. The glyph is a host Lucide icon
  (`IconBookOpen` / `IconServer` / `IconBot`) inside a chip wrapper; do not
  pad or resize the SVG itself, because Lucide already sets inline size.
  An empty level offers the same primary action rather than being a dead end,
   and a search with no matches says so and suggests widening the level filter.
- When the viewport is narrow the toolbar stacks: the segmented control spans
  the width with evenly divided segments, search sits below it, and the
  actions wrap left-aligned. Group headers drop the resolved path so row copy
  keeps the width.
 - Skills exposes a Market action beside New and Scan other tools. Market is a second view
   of the same page, not a new Settings destination: browse catalog sources,
   preview the assembled markdown (including inlined sibling `.md` files), and
   install through `skills.create`. Market installs always land in Global
   (`~/.agents/skills`) regardless of the project picker, and the sheet
   names that destination explicitly. Built-in picks are English-titled
   offline fallback. Default GitHub
   sources are queried with user-added sources; a remote badge uses `sourceId`,
   not id collision with builtin rows. Documents that would exceed the 128 KiB
   host cap cannot be installed. A preview that fails is reported in the sheet
   with its reason and a Retry action — the install button may sit disabled,
   but never without an explanation — and a market whose sources were refused
   by the public-network guard says so instead of calling every source
   unreachable, because a proxied user sees that refusal while the same URL
   opens in their browser (ADR 0177). Back reloads the skill list.
- Skills also exposes **Scan other tools** in its toolbar. The explicit scan
  opens inline on the Skills page, and imported entries follow the page's
  write destination (Global). The native file and folder import actions
  remain available in their level groups, each landing in its own group.
- MCP exposes **Scan other tools** beside Add and Market. The explicit scan
  opens inline on the MCP page. Imported servers follow the current Global /
  Project filter and selected project; secrets and header values are never
  shown in candidate rows.
- The Subagents create/edit sheet pins a model with a searchable, provider-
  grouped anchored menu — the same option-menu control the service picker uses
  — over the configured, runnable models the Composer offers, plus an
  inherit-session option. A native `<select>` cannot serve this list: an
  install can configure dozens of models, and only an anchored surface scrolls
  inside itself and accepts a filter. Its thinking selector offers inherit-session,
  do-not-send, and the seven canonical levels. Every option comes from the
  configured provider catalog, so the sheet never accepts a hand-typed model
  id; when no provider offers a runnable model it shows an empty state whose
  action opens Models.
  A pin that is no longer configured remains visible so editing does not
  silently drop it. The stored frontmatter value is still
  `vendorKey-or-name/modelId`; generic or colliding provider aliases use a
  unique display name, then the stored provider id, to keep each provider's
  choices distinct.

- The selected model-configuration thinking chip uses a solid accent fill with
  inverted primary text in both light and dark themes, so the enabled level is
  visually distinct from the track.

- Agents open one **New agent / Edit agent** sheet over the unified
  definition fields: stable `id` (declared, never derived from the name),
  display `name`, `description`, persona body, and ordinary tools. Above
  the name field the create sheet shows a "Start from template" row with
  two chips — blank start and the one general template; there are no role
  template chips. Picking the blank chip resets the draft to the blank
  template. Picking the general chip fills those fields from the shipped
  `general` definition parsed in `@pi-desktop/shared` (`tools: "*"`, no
  model/thinking pin), the same fields Copy as mine pre-fills. The
  description field of every agent is a neutral identity summary
  (labelled Description / 简介), not dispatch guidance. The tool grant row
  offers three states — all ordinary tools (`"*"`), an explicit tool list,
  or none (`[]` for a pure coordinator) — and never offers delegation or
  position-bound tools, which follow from organization and runtime
  position. Model, thinking, output limit and scope sit behind an Advanced
  disclosure that starts closed on create and open on edit. The output
  limit caps one agent's own responses; empty reads as "follow the model".
  It is separate from the model binding's Advanced **Max output** because
  the binding caps every caller of that model. The model field is a picker
  over the configured providers' models producing the object pin
  `{ providerId, modelId }`; there is no hand-typed pin entry. With no
  providers configured it shows an empty state whose action opens Models.
  A builtin keeps its Built-in row, which is switched but never edited; the
  editor is for user-owned agents only.
  The create/edit sheet stays compact at desktop sizes: form controls are
  local filled wells with restrained padding, the prompt editor is the only
  intentionally tall control, and Advanced remains a compact disclosure. Hover
  and focus lift a control without adding a persistent in-flow divider; invalid
  form state is announced from the shared error region.

- The Agent view opens with a **Main-session self-handoff** section
  (zh-CN 主会话自交接), above the Execution management section: one
  full-width shaded row in the same threshold-cluster form — context size
  (edited in `k tokens`, remembered default 200000), context percent
  (whole percent of the model's full configured window, remembered default
  80), or off. It is the persistent program-owned `AppSettings.mainSelfHandoff`
  (`{ kind: "off" | "context-tokens" | "context-percent", value?: number }`,
  default `off`, which is how every settings document written before the
  feature reads) and applies to the main session only — never per-agent,
  never inherited by delegates. The feature is runtime-owned (ADR 0357):
  when the runtime's next-request occupancy estimate (authoritative over
  the exact figure the context display shows) reaches the threshold at a
  safe turn boundary, the runtime makes one isolated, tool-free summary
  request on the currently selected model — no handoff tool on ordinary
  requests, no parked ask, no forced `tool_choice` — and, once the reply
  validates, installs it so the main agent continues with the
  message-flow history plus that latest handoff injection. A failed,
  cancelled, or stale summary attempt installs nothing and the run keeps
  its original context; there is no submission to park or discard.
  Durably, an installed handoff is recorded identity-only
  (`details.mainHandoff {version, generation}` — the body lives in the
  checkpoint's retained tail, never in the record; older records that
  still carry a body are read compatibly, with the body ignored). A saved
  change takes effect like a
  model switch: an in-flight request is not rewritten and the next prompt's
  launch captures the new threshold (no live setter).
- The 子代理 / Subagent view opens with an **Execution management** section
  (zh-CN 运行管理), whose heading is the section's only heading: it holds three
  program-owned rows — check subagent progress (zh-CN 主动检查子智能体),
  self-handoff (zh-CN 子代理自交接), and explicit termination
  (zh-CN 显式终止) — each a
  full-width shaded row with its feature name as the row's left label and the
  controls on the right, stacked at every width, above the Available subagents
  section (search, create, and the Built-in / Global groups). The two threshold
  rows use the
  same compact threshold cluster on the control line, flush to the row's right
  edge: a bounded numeric field (64 px wide on the shared field height, centred
  on tabular figures, no native stepper) with its unit, then the kind selector
  last. The selector is therefore the row's rightmost control, and the cluster
  ends on the row's content edge at every width — including the stacked narrow
  row, which right-aligns the cluster rather than letting it fall to the text
  edge. Value, unit and selector each own a reserved column, so the selector
  keeps its x position, its width and its right edge when the selected kind's
  label or unit changes — including `off`, which renders no field at all rather
  than a hidden or disabled focus target while its columns stay reserved. The
  selector column is sized by the longest option label the locale can show (a
  hidden sizer holding every option label, so it never sizes to the label that
  happens to be selected), with an 88 px floor and no fixed 180 px box. The row
  keeps a draft per kind, so switching away and back restores what the user last
  typed. The label column shrinks first, so a long selector label or a long
  localized unit elides inside its reserved column (the unit keeps its full text
  as its title) instead of separating the number from its unit or moving the
  selector, and a narrow destination stacks label above controls and shrinks the
  selector column without horizontal overflow.
- The two threshold rows read one vocabulary: the selector offers the same option texts in
  both rows, in the same order (context size, tool calls, elapsed runtime, off —
  from the shared `settings.subagentSelfHandoffKind*` copy), and the units are
  shared too. The
  context trigger is labelled as a context size/count (English Context size,
  zh-CN 上下文数) and edited in the literal unit `k tokens`; the time trigger is
  edited in `minutes` while the wake section keeps persisting seconds.
- Check subagent progress is the persistent program-owned `AppSettings.subagentWakeup`
  (`{ kind: "time" | "tool-calls" | "context-tokens" | "off", value?: number }`,
  default time 900 within 1–18000 seconds (edited in minutes, up to 300), tool-calls remembered default 50 inside
  1–10000 incremental calls per child, context-tokens remembered default 200000
  inside 1000–1000000 tokens upward crossing with rearm; a saved explicit value
  keeps its figure;
  `off` disables progress resumption only). The user selects ONE kind; the
  program owns when the model resumes under one cadence across explicit
  `TaskWait` and the implicit idle resume (`TaskList` is a snapshot read and
  never enters that cadence) —
  child callbacks never trigger the model early. An attached child's result /
  completion delivery always resumes the parent and has no off switch. The
  context kind is edited in `k tokens` (1–1000, step 1) while the persisted
  value stays a raw token count, so the stored contract is unchanged. A stored
  count that is not a whole thousand keeps its exact figure — 1500 tokens reads
  as 1.5 and is written back unchanged unless the user edits it — so opening,
  leaving, or switching kinds never migrates stored data. The time kind is
  edited in minutes over the same 1–18000 second range and saved back as whole
  seconds, so a stored figure that is not a whole minute keeps its exact
  seconds — 90 reads as 1.5 minutes and 100 as 1.67 — and is never rewritten by
  opening, leaving, or switching kinds. The row carries a
  helper that results always resume the parent; there is no completion toggle
  and no per-call model override. Persistence is host `AppSettings` through the
  settings-set boundary (shape-validated, range-clamped on read; legacy stored
  `onCompletion: false` is ignored), and launch plus the live runtime setter
  apply the selection to waits and the idle resume (see
  `../03-runtime/02-agent-runtime.md` §5f). The user-configured `time` value
  (max 18000, i.e. 300 minutes) cannot be shortened or restarted by the model; there is no global
  child-run timeout.
- Self-handoff is the persistent program-owned `AppSettings.subagentSelfHandoff`
  (`{ kind: "off" | "context-tokens" | "tool-calls" | "runtime", value?: number }`),
  stored in the runtime's canonical units: context-tokens 1000–1000000 tokens,
  tool-calls 1–10000 calls (remembered default 50), runtime 60–18000 seconds
  (edited in minutes, up to 300; remembered default 900 = 15 minutes), context-tokens remembered default
  200000; a saved explicit value keeps its figure. The card defaults to
  `off`, which is also how every settings document written before the feature
  reads. The context kind is edited in `k tokens`, tool calls in calls, and the
  runtime trigger in whole minutes; only the display converts, so the persisted
  shape and runtime semantics stay as documented in
  `../03-runtime/02-agent-runtime.md`.

- There is no explicit-termination row (retired, ADR 0358): the
  `subagentContinueOnText` toggle, its copy, and its settings search
  entry are gone, and the Execution management section carries only the
  wakeup and self-handoff rows above. A settings document or save still
  carrying the legacy field is accepted inertly — the field is ignored,
  never validated or forwarded, and never takes effect — so opening
  Settings never shows a control for it and saving never depends on
  it. Delegate termination is always the passive loop: the last text
  reply ends the run and is delivered as its report; runtime semantics
  are in `../03-runtime/02-agent-runtime.md`.

### Instructions (`instructions` tab)
- Edit the global instruction Markdown used by every PI-Desktop Agent session.
- Show the resolved instruction-file path and save through the host-backed
  instruction API; project instructions remain managed from the active project
  menu and are resolved after the global layer.

### Inline import workbenches
- Model configuration, external skills, and external MCP scans live inside
  Models, Skills, and MCP respectively. Each page keeps an explicit scan and
  selection panel; opening or closing the panel never starts a scan.
- When an import panel opens, show its scan-scope explanation directly above
  the Scan action; it does not require a help icon. Result-specific guidance
  remains attached to its existing control.
- Skills and MCP imports use the destination selected by the page's current
  Global / Project filter. Project scans and writes carry the selected project
  path, and the scan panel resets when that scope changes.
- Settings has no session-import panel. Session ingestion is available to
  plugins through the existing host-owned plugin session API; project binding
  and refresh behavior remain documented with the plugin session contracts.

### Project archive
- Reuses the durable Projects index as a settings-scale management surface
- Always includes archived records; archived rows are grouped, never hidden, so
  the destination still has no visibility toggle
- Supports project search, add, select, activate, pin, archive/restore, and
  close
- A successful session import bound to an archived project restores that
  project's renderer presentation state after the session refresh, making the
  imported session visible in the default sidebar. Ordinary refreshes and
  skipped imports preserve the archive choice.
- Add project opens the Create project dialog. The user supplies a display name
  and can select multiple local folders in one native picker; the first folder
  is the primary root of one logical project, and the remaining folders are
  retained as roots of that same project rather than separate project tabs.
  Chats, project instructions, and project memory are shared by the group.
- The destination is one workbench (D267), revised by D455 into a one-column
  list with an in-row inspector, and revised again into an inset grouped index
  in the iOS sense: the selected row is the header of its own card, so the
  detail opens under the row and repeats nothing the row already states. One
  toolbar leads the page and nothing is expanded in it: like the capability and
  inline import workbenches, the destination carries no description line, so no
  sentence sits between the page title and the controls. It reuses the same
  composition, control height, and row rhythm as the agent capability pages
  (D257) and adds no page-specific chrome.
  1. **Toolbar** — one row carrying the Recent/Name sort as the shared
     segmented control, the search field with a clear affordance and a match
     count while searching, and the primary Add project action right-aligned.
     The destination shows no page-level totals: there is no hero block,
     decorative gradient, counter banner, or inline counter run. The per-group
     counts on the index sections are the only totals, so a number is never
     repeated in two places
  2. **Workbench** — one column. The always-visible index sections run Pinned,
     All projects, Archived as non-interactive header lines, each carrying its
     label and row count. Every section is a labelled region wrapping its own
     list, so the header is never a non-list child of a list and each row keeps
     its group name in the accessibility tree. Clicking a row opens its card
     under that row at full content width, and that row's disclosure indicator
     turns down while the card is open. Empty sections are omitted, and an index
     with no rows renders one quiet empty state instead of the workbench
- Row anatomy reads left to right as identity and right to left as detail: the
  color glyph, the project name with one status tag (Active, Open, or
  Archived), and the shortened monospace path that tells two same-named
  projects apart, then the right-aligned session count and relative last-active
  time, closed by the row's disclosure indicator. The colored glyph uses Folder
  for ordinary projects and a filled Star for pinned projects. Rows are tiles
  separated by the row gap, never by rules. The index starts closed: clicking a
  row opens its card and keeps Settings open, clicking that row again closes the
  card, and clicking any other row moves the open card to it. The disclosure
  indicator turns down only while the card is open, so it never claims a closed
  card is open. Double-click or Enter activates the project and returns to chat
- The card under the selected row is the detail panel, and it repeats nothing
  the row already states — no second copy of the name, the path, or the status
  tag. It opens with an action bar (New task, Open while the project is not the
  live workspace, and the overflow menu), continues with the read-only folder
  and branch facts and the sessions count, and ends with the chats themselves.
  The overflow menu groups create/edit actions above pin, archive/restore, and
  the destructive Close action, and closes on Escape or any outside press
- The inspector menu includes Project memory. Its editor is a compact
  viewport-level dialog with a list of editable memory cards. Each card
  supports an optional title, multiline content, and removal; the dialog also
  supports adding entries, shows an empty state, and keeps Cancel/Save
  actions. Saved entries are scoped to that project's path and are available
  in later chats for the project.
- Project search also matches session titles. Matching a session keeps its
  owning project in the index; opening that project lists the matching sessions
  ordered by latest activity, shows a count and relative update time, and reveals
  additional rows in batches of eight rather than silently truncating the
  history
- Activating a project or project session returns to chat; archive and close
  actions keep Project archive open even when the active workspace changes
- Opening an archived project also clears its renderer-local archive state so
  the project becomes visible in the home sidebar; merely selecting its row
  for inspection does not restore it.

### Info
- app/host/protocol versions + open logs
- **Report a problem** row: one action opens the GitHub bug issue form in
  the system browser. Electron Main owns the URL (`pi-desktop/app/openFeedback`),
  prefills app version, OS, and environment from Main-owned version info, and
  never accepts a renderer-supplied destination (D313 / ADR 0157)
- Updates row with the current delivery state and one applicable action:
  Check for updates, View release, or Restart to update
- **Developer** card:
  - developer mode is off unless the optional persisted
    `AppSettings.developerMode` value is `true`
  - the developer mode switch unlocks the Open console button, F12 on every
    platform, Ctrl+Shift+I on Windows/Linux, the macOS View-menu developer
    tools item, Copy conversation ID / Open session path on the conversation
    overflow menu. Remote Hosts remains available independently.
  - disabling developer mode closes an open console and disables or removes
    every entry point; Settings search indexes the card, switch, and console
    action
- The Updates row always exposes a Release notes action. It opens a modal
  containing the complete shipped stable changelog in newest-first order,
  localized to the product language and marking the current and available
  versions when present
- When an update is available, downloading, or downloaded and Main attached
  localized product notes, the Updates row shows a compact "What's new"
  list under the status text (same notes as the ambient banner; D164). The
  full-history modal remains available when the app is up to date or update
  checks are disabled in development
- Dismissing an update applies to that version across restarts. In-app
  dismissal cancels an active download and prevents install-on-quit; discovery
  continues, and a newer version clears the dismissal and resumes automatic
  delivery.

## 3. Navigation rules

- Profile footer / command palette open Settings full page (default General)
- Composer model menu and provider setup actions deep-link to the Providers
  card inside Agent
- Plugin management remains available from the app shell's independent
  **Plugins** destination, including load, enable, disable, and uninstall; it is
  not duplicated in Settings
- Project archive is indexed by Settings search and is not duplicated as a home
  sidebar destination or standalone global-search page
- The window header's close control returns to chat from its trailing edge and
  is the first focus stop when Settings opens; the rail has no pinned footer
  action, no back-to-app action, and the in-page search pill is gone.
- Developer-only destinations, where declared, join and leave the rail, page,
  and search as one unit. Cloud sync and Remote Hosts are Experimental but not
  developer-only, so both remain available in packaged builds and are not
  hidden when developer mode changes.

## 4. Acceptance

1. Opening Settings presents the one floating window over chat: the app
   sidebar, chat shell, and work panel stay mounted behind it and are inert
2. The window header shows the Settings title focused on its close control on
   entry, and the rail shows
   exactly General / 常规, Chat / 对话, Agent / 智能体, Models / 模型,
   Instructions / 指令, Skills / 技能, MCP, Projects / 项目, Cloud sync / 云同步
   and Remote Hosts / 远程主机 (both Experimental, all builds), and Info / 信息 in
   that order. There is no in-page search pill, no pinned footer action, and no
   Shortcuts / 快捷键 or Voice rail row: Live Voice and keyboard shortcuts render
   inside General. The rows are grouped under Preferences / 偏好, Agent / 智能体,
   Workspace / 工作区, and System / 系统. There is no Usage / 用量 destination.
3. Appearance is part of General and has no standalone rail destination
4. Providers is part of Agent and has no standalone rail destination
5. Plugins has no Settings destination; the app-shell Plugins page supports
   load, enable, disable, and uninstall
6. General shows the host-backed Appearance card plus the Live Voice and
   Keyboard shortcuts cards; the Chat destination shows Permissions and
   Defaults, including the Command shell and send-while-running rows; Info shows
   the Developer card. Plugin-contributed destinations, when present, appear after
   every core group under Extensions. Each destination is a renderer-composited
   sandboxed surface: it preserves the window plate, its header, the Settings
   rail, and content geometry. Native drag regions and window controls stay on
   the app chrome outside the plate. Token usage lives in plugin
   `pi.token-insights`, not Settings.
7. Provider secrets never display raw key values
8. Model configuration shows compact Defaults, separate vendor accounts, the
   account edit/add dialogs, and AI service cards rather than a dense always-on
   form dump
9. A row's or card heading's explanation is not a permanent second line: it
   travels as a string into the question mark beside the title, which reveals
   it on hover and keyboard focus and keeps at least 4.5:1 contrast against its
   card surface in both light and dark themes. A row's live value (the pinned
   default model) is data rather than prose and stays visible, and a form
   field's hint follows the same rule as a row's explanation
10. The window plate is centered and fixed: dragging its header or edges does
    not move or resize the app window, and the native titlebar outside the plate
    keeps all window drag, resize, and minimize/maximize/close behavior
11. Resizing the app window expands or contracts the plate up to its
    destination's preferred size; at narrow widths the plate becomes a
    near-fullscreen inset, the fixed rail narrows, and the page does not gain
    horizontal overflow
12. Project archive always exposes archived records and can restore them without
    duplicating the index in the app shell
13. Project archive renders no description line — no hero, banner, or page-level
    counter run — above one search + sort toolbar and a list + one-column
    workbench whose index holds the Pinned / All projects / Archived section
    headers; each header's count agrees with its rendered rows, the index starts
    with nothing expanded and a click opens one row's card without leaving
    Settings, sorting reorders rows inside every section without hiding any, and
    clearing the search restores the complete index
14. Info renders disabled, checking, up-to-date, available, downloading,
    downloaded, and error update states without adding another destination
15. Settings dropdowns use `SettingsMenuSelect` (anchored menu), never native
    `<select>`. Native select option lists outside Settings remain readable in
    both light and dark themes, including when Chromium delegates the opened
    list surface to Windows
16. Shortcut recording rejects modifier-free non-function keys, reserved
    editor/OS chords, and conflicts; successful overrides immediately drive
    app behavior and macOS menu accelerators and survive restart
17. Developer tools remain unavailable by default; enabling developer mode
    unlocks the localized Settings action and platform shortcuts, persists
    across restart, and disabling it closes an open console
18. Context management exposes no settings at all; protection is always on and
    its budgets scale with the active model's context window, so no persisted
    value can leave a small-window model uncompactable or the guard disabled
19. (SUPERSEDED — D670 / ADR 0343.) The default operating-mode selector
    (Agent / Plan / Goal) is removed; the default primary Agent resolves
    through the catalog with fallback to the builtin `default`.
20. Command shell selection persists a platform-valid catalog ID, exposes
    status only when it adds information (default, unavailable, fallback, or no
    effective shell), and never authorizes a stale ID/dialect
21. Skills, MCP, and the 子代理 / Subagent view each render one toolbar above
     one panel; the level filter changes which groups appear without hiding
     the toolbar or the primary actions, and the counts on the segments agree
     with the rows the panel renders under the active search. Skills has no
     level filter: it renders one flattened list with its project picker
     always visible
22. Each capability surface can create, edit, and delete a capability without
     leaving Settings; new capabilities land at the level the filter points
     at (Skills: the create sheet's Global / Project selector, defaulting to
     Global and naming the snapshot project it will write), the primary
     action names that destination, and on Skills the Project option is
     disabled with its reason noted when no project is selected, instead
     of falling back silently to Global. Switching
     workspace or picker behind an open sheet never retargets its write
23. Removing a capability requires two presses of the same menu item, the
    second press labelled as the confirmation, and the arming lapses on its own
    if the menu is dismissed
24. Revealing a project-level skill opens that project's file, not a global
    file of the same id
25. Toggling one capability leaves every other row interactive, does not
    replace the list with skeletons, and restores the previous switch position
    if the host rejects the change
27. The Skills page Market view browses public-HTTPS catalogs, previews
     the assembled document, and installs only through `skills.create` into
     Global; oversized expanded documents are refused and source badges
     follow `sourceId`
28. All Settings UI must use shared primitives from `components/ui.tsx` and
    `components/settings/`:
    - Boolean toggles → `SettingsToggle` (not inline `<button role="switch">`)
    - Multi-option selectors → `SegmentedControl` (not inline
      `<div className="settings-segment">` with manual button loops)
    - Dropdowns → `SettingsMenuSelect` (not native `Select` / `<select>`)
    - Checkboxes → `Checkbox` (not inline `<label><input type="checkbox">`)
    - Buttons → `Button` (not raw `<button>` with manual class names)
    - Status indicators → `Badge` (not inline `<span>` with manual classes)
    - Layout → `SettingsCard` + `SettingsRow` from `features/settings/primitives`
    Inline reimplementation of any shared primitive is a spec violation.

## 5. General chrome metrics

The window retains the Codex gold chrome while the content pane uses the plate
width:

| Token | Value |
|---|---|
| Rail width | 252px inside the 1120px plate (`--ds-settings-nav-width`); 216px at narrow widths |
| Rail surface | Shared sidebar material; light opaque fallback `#f3f3f3`, native glass on macOS |
| Window header | 44px across the plate, title + close control; not a native drag region |
| Rail surface | Shared sidebar material; light opaque fallback `#f3f3f3`, native glass on macOS |
| Top band | content pane only, inset by the rail width; rail keeps its own surface |
| Active nav pill | denser 6px/10px pad, ~8px radius, gray mix on rail |
| Section title | 28px / 560, first baseline ~y70 |
| Content width | Full available pane width after rail and gutters |
| Card radius | ~14px elevated stroke |
| Toggle | **32×20** thumb 16, neutral accent on (not green) |
| Open-target pill | leading VS Code glyph |
