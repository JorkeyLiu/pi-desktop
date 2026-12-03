# Vendored, locally maintained upstream plugin

`pi.file-manager` is a third-party plugin that also ships through the official
marketplace. This directory is the copy every installation gets out of the box
(ADR 0241). Since the `0.5.3-pi.1` local revision it is also a **deliberately
maintained local variant**: the shipped view is built from the `views-src/`
source in this directory rather than taken from an upstream artifact, so these
bytes are **not** identical to any upstream release and nothing here claims
they are. The base release, the local revision, every shipped checksum, and the
command that rebuilds the view are recorded below.

## Origin

| Field | Value |
| --- | --- |
| Repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Base tag | `v0.5.2` |
| Base commit | `d36ebe9f7fb82ee71e87670b0a65403660b18a00` |
| License | MIT (see `LICENSE`; upstream ships no license file) |
| Local revision | `0.5.3-pi.1` (`manifest.json`, `views-src/package.json`) |
| Marketplace entry (unchanged) | `pi.file-manager` 0.5.2, audit passed, artifact `c8416b755e5624ad30110176caa512cd433fdf699ef32c7a2ba2df7f2df2b0f5` (1462096 bytes) |

The upstream files this revision did not touch are byte-identical to that commit
and are marked so below. Line endings are LF: the upstream commit stores LF, and
this repository's `.gitattributes` keeps it that way.

## Shipped files and provenance

| File | Bytes | sha256 | Provenance |
| --- | --- | --- | --- |
| `main.js` | 63234 | `43cface10124728f16e72530e699678177f97353b57190532e89c03186e6960d` | upstream-identical |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` | upstream-identical |
| `manifest.json` | 16619 | `c86f7059bd4a43e3ab6c4b87b15927957e8f8ab4d76f2d962ca77c83d7f894e0` | locally revised (upstream: 14171 / `751a5c86d6e4901cf7fc7f5d9e1de99c90c6dc0798b316500d20781d779e4188`); an English local-revision note is prepended to the upstream `changelog` text, which is otherwise kept verbatim |
| `views/assets/index.js` | 1347990 | `a18ce56431f6ec36e0c8aff985cb83494715abe805a44b36724475a52e2db7e6` | locally built from `views-src/` (upstream: 1345417 / `d0a1dc369764bed2ab12ce0e65fe983fe0b4f9919f2f8ff4546b736208d66dac`) |
| `README.md` | 22055 | `5c24692c627499a694a488d964002e67e4d446ba3372d0e0afa5ff5b4a2bfa77` | locally revised: upstream text kept, an English local-revision section appended (upstream: 20039 / `8c524f6d13eac557e286fa0ec9b9cf5138bed0bd66d4a7914f3484443e627a01`) |
| `CHANGELOG.md` | 20771 | `f368ce52cf0afb54d5de7a0e7d6c83a4d8c2ff03509925fbb45a59e53fb2fb17` | upstream file plus a leading `0.5.3-pi.1` section (upstream base: 17954 / `54ed78222060ecd2287b58514dea7a4530f5d58457ded7c422e57df9ba897306`) |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` | local addition (MIT text; the upstream release carries no license file) |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` | local addition: `{"type": "commonjs"}`, so a checkout classifies `main.js` correctly under the ancestor `"type": "module"` |
| `.gitignore` | 162 | `ddcc759f6e482b90d6ecfd377e1d97792b26a86f096067460e87eb3b0cacd6d7` | local addition: upstream's root ignore rules (`views-src/node_modules/`, `dist/`, `.pi/`, editor files) |

## View source

`views-src/` is the upstream React source of the view, vendored so the shipped
bundle is no longer an opaque artifact. Included: `src/**`, `index.html`,
`vite.config.ts`, `postcss.config.js`, `tailwind.config.js`, `tsconfig.json`,
`package.json`, `pnpm-lock.yaml`, the six `verify-*.mjs` harnesses, and a
two-line `pnpm-workspace.yaml` (see below). Excluded: `node_modules/`, `dist/`,
build caches, and upstream repository history — this is a source drop, not a
git clone, and `node_modules` is never committed.

The vendored source keeps upstream's own conventions, including its Chinese
comments and harness output. Repository-side records — this file, ADR 0241,
`apps/desktop/test/*`, and the specs — are English.

The line runs through the shipped text files too. Everything this revision adds
to them is English: the leading `0.5.3-pi.1` section of `CHANGELOG.md`, the
prepended local-revision note in the manifest's `changelog` string, and the
`README.md` section appended after the upstream text. The upstream prose those
files already carried is kept as upstream wrote it, in its original language,
and only the manifest's `i18n` copy is localized on purpose.

Packaging is unchanged: the published `.piplug` holds only the files a plugin
installs from (`manifest.json`, `main.js`, `README.md`, `CHANGELOG.md`,
`.gitignore`, `views/index.html`, `views/assets/index.js`), never `views-src/`.
`pi-plugin pack` on this directory would include the source, and the plugin
center's audit rejects such a package — pack from a copy with `views-src/`
removed.

`pi-plugin check` reports one expected warning, `permission.unused` for
`clipboard.write`, because `main.js` never calls `clipboard.writeText` itself:
the copy runs in the sandboxed view over the panel bridge. It is not silenced by
adding a dead call to `main.js`.

### Reproducing the shipped bundle

```bash
cd apps/desktop/resources/plugins/pi.file-manager/views-src
pnpm install --frozen-lockfile   # own link tree, reuses the global pnpm store
pnpm typecheck                   # tsc --noEmit
pnpm verify                      # six offline harnesses, including verify:pane
pnpm build                       # vite build -> ../views
```

`pnpm build` is deterministic: two consecutive builds of this source produce
identical bytes, and that output — `views/assets/index.js` and
`views/index.html` — is exactly what ships. `pnpm-workspace.yaml` contains
`allowBuilds: { esbuild: true }`: pnpm ≥ 10 does not run dependency build scripts
unless they are approved, and pnpm 12 no longer reads the
`pnpm.onlyBuiltDependencies` field upstream declared in `package.json`. Without
it `--frozen-lockfile` fails with `ERR_PNPM_IGNORED_BUILDS`; with it the install
needs no flag. Give a worktree its own link tree; the pnpm content store may be
shared.

### Source/artifact synchronization

Two guards, and they answer different questions.

`apps/desktop/test/bundled-plugins.test.mjs` recomputes a digest over every file
under `views-src/` (excluding `node_modules/` and `dist/`): one
`relative/path<space>sha256` line per file, sorted by path, hashed as UTF-8.
Recorded value:

```
views-src sorted digest: a7418d7c6c8a83b6eca69e2590404dc245d179c9b24155f94681642e67704c6b
```

That digest is a provenance record over the checked-in source: editing a
vendored file without updating this record fails the test, so the source cannot
drift away from what this file describes. It does **not** prove that the
shipped bundle was built from that source — a stale bundle plus a fresh digest
passes it.

The artifact proof is the build. Build into a throwaway directory and compare
the bytes with the table above — this also works in a working tree where the
bundle is not committed yet, where `git status` cannot tell a consistent
artifact from a stale one:

```bash
cd apps/desktop/resources/plugins/pi.file-manager/views-src
pnpm exec vite build --outDir /tmp/pi-file-manager-build
shasum -a 256 /tmp/pi-file-manager-build/assets/index.js ../views/assets/index.js \
  /tmp/pi-file-manager-build/index.html ../views/index.html
```

Each pair must print the same digest. A pair that differs means the shipped
bundle is stale: keep the build output and update the checksums above in the same
change. `pnpm build` writes the same bytes straight into `views/`; the separate
output directory only keeps the comparison from depending on Git state.

## Local changes

Four groups. Each is a deliberate local decision, recorded so a future re-sync
re-applies it instead of silently dropping it.

1. **In-pane way back after a host open request** (0.5.3-pi.1). The host
   collapses the left file list when it asks the view to show a file, and that
   collapse is persisted. If the file then fails to open — most visibly right
   after a project switch — the pane used to keep only its "type a search term"
   hint, and the only exit was the small toolbar toggle that had just collapsed
   the list. The empty state now offers a localized **Show file list** button
   next to the hint when, and only when, the list is collapsed and no file is
   open. An open file still keeps the list collapsed; the 0.4.0
   collapse-persistence behavior is unchanged.
2. **Host open requests resolve against the live project** (0.5.3-pi.1). The
   group the view displays can lag behind `workspace.get()`; a relative request
   used to be resolved against the stale group's primary root, opening a
   same-named file of the previous project, which the following poll then cleared
   away together with the tree and the file. The request is now planned against
   the live workspace, the group is applied first, and a poll no longer discards
   the file it just opened. The dirty-buffer guard, the stale-request guard, and
   the folder-switch confirmation are unchanged.
   The two-second poll and the dirty-buffer confirm then had to be ordered
   against each other, which they were not: a poll delivering the group already
   on screen asked again about the file the host had just opened there, and a
   poll arriving while the guard was open replaced the pending open request, so
   "Discard" applied the group without opening the requested file. The decision
   now lives in `views-src/src/lib/workspaceTransition.ts` and compares the
   applied group first, keeps an explicit host-open intent for that same group
   while the guard is open, and only then asks about unsaved edits. A genuinely
   newer group still replaces the pending intent, and cancelling leaves the view
   on the current project with its buffer intact.
3. **Copy full text** (0.5.3-pi.1). A toolbar action on text files writes the
   buffer the editor currently holds — including unsaved edits — with the
   manifest's new `clipboard.write` permission, over the public
   `clipboard.writeText` panel channel. An empty file copies an empty string and
   still reports success; success and failure are localized inline feedback; a
   result that arrives after the user switched files is dropped instead of being
   attached to the newly opened file.
4. **Repository-side packaging**: `"license": "MIT"` in the manifest, the
   CommonJS `package.json` marker, the vendored `.gitignore`, `LICENSE`, the
   `CHANGELOG.md` local section, and this record. The manifest's descriptions
   and `safetyNotes` name the copy capability.

## Clipboard: what the host actually does

- **Declared, granted at launch, no prompt.** The manifest declares
  `["ui.view", "fs.read", "clipboard.write"]`. A bundled plugin's declared
  permissions are granted when the host loads it; this host has no first-use
  confirmation flow for `clipboard.write`.
  `docs/spec/07-plugins/13-plugin-permissions-matrix.md` used to describe that
  permission as "confirm on first use" — it now says what the code does. No
  prompt system was added for this change, and no user-consent claim is made
  anywhere in this repository.
- **One enforced write path.** `plugin-runtime.ts` lists `clipboard.writeText`
  among the panel channels (`apps/desktop/electron/main/plugin-runtime.ts:549`),
  dispatches it to `api.clipboard.writeText` (`…:2434-2436`), and that method
  calls `assertPermission(loaded, "clipboard.write")` before
  `services.writeClipboard` (`…:5873`). The write is audited. An undeclared or
  ungranted plugin gets `PERMISSION_DENIED`; an empty string is written like any
  other value.
- **Write-only and text-only.** The view never calls `clipboard.readText`,
  `clipboard.getHistory`, or any read channel, and declares no `clipboard.read`.
  It writes exactly one string per explicit user click, taken from the open
  text buffer; nothing is written on open, on poll, or on a timer.

## Update semantics

The catalog entry and its upstream URL are unchanged. `sync_builtin` keeps an
installed row whose source is not `builtin` as long as this build does not ship a
*strictly newer* version, and the catalog offers a version only when it is
strictly newer than the installed one (ADR 0241). `0.5.3-pi.1` is above `0.5.2`
and below the next stable `0.5.3`, so:

- an installed older copy is upgraded to this build;
- a future upstream `0.5.3` (or later) is still offered to the user as an
  update, and installing it legitimately supersedes this local revision;
- nothing here adds a new update channel or pins the local build above upstream.

## Re-syncing a newer upstream release

1. Check out the new upstream tag and confirm the marketplace entry points at
   the same bytes.
2. Replace the upstream-identical files and the upstream halves of
   `manifest.json`, `README.md`, and `CHANGELOG.md` with the tag's copies, **as
   LF**: `git archive` applies the checkout's line-ending conversion, so extract
   the blobs from the working tree (or with `git cat-file blob`) instead of from
   an archive.
3. Replace `views-src/` with the tag's `views-src/` (no `node_modules`), then
   re-apply the four local changes above **by editing that source**, not by
   carrying a binary patch: the empty-state reveal, the live-project host-open
   plan, the copy action with its late-result guard (and its `verify-pane.mjs`
   assertions), and the packaging files.
4. Rebuild with the commands above, copy `views/index.html` and
   `views/assets/index.js` into `views/`, and update the checksums, the
   `views-src` digest, `Origin`, the local revision, and this file.
5. Run `node --test test/bundled-plugins.test.mjs` and
   `node --test test/plugin-clipboard-write.test.mjs` in `apps/desktop`, plus
   `pnpm typecheck && pnpm verify` in `views-src`.
6. Keep the marketplace entry published upstream separate from this record: an
   upstream release replaces the local revision; it does not have to match it.

## What 0.5.2 adds

A folder switch that looked like it worked but did not. The host reports a project
folder with forward slashes (`C:/Users/.../Docs`) while this plugin's own process
stores the remembered choice through Node's `path.resolve`, i.e. with backslashes
(`C:\Users\...\Docs`). `samePath` / `matchRoot` compared the two forms literally and
then case-insensitively, never separator-insensitively, so the value just written
matched no root at all: the containment base fell back to the primary folder. The
view's header still showed the sibling folder (it compares its own untouched copy of
the host string), while the main process listed and read the primary folder - and
reopening the view lost the choice entirely.

`canonicalPath` now folds backslashes to forward slashes (trailing separators and the
case-insensitive fallback stay as they were) in both implementations, so a memory
written before this release heals as well; nobody has to switch again. The tests grew
the shape they had missed: the jail harness now reports folder roots with forward
slashes like the real host, with a section that fails without the fix, and the pure
checks assert that the same directory in either spelling matches.

> The published 0.5.2 package's `manifest.json` carries CRLF: it was packed from a
> Windows checkout that had rewritten that one file. Every other file in the package,
> and every file in this vendored copy, is LF - so a re-sync should expect the tag's
> bytes, not the artifact's manifest.

## What 0.5.1 adds

Two defects of 0.5.0 on the folder switch:

- Opening a file with the system default app, or revealing it in the file manager,
  named the entry relative to the folder the view was browsing. The host resolves a
  relative path against the **workspace** root, so with a sibling folder selected a
  same-named file in the primary folder opened instead, and a file only the sibling
  folder holds reported not found. The view now sends an absolute path whenever the
  selected folder is not the primary one, and the host accepts an absolute path that
  lies inside a registered folder root of the open project (ADR 0253) — for those two
  actions only, with the declared scope, the credential deny list and the
  protected-path guard unchanged.
- The editor pane showed its empty state while its buffer still held the previous
  folder's document, so switching back to a same-relative-path file or pressing
  Ctrl+S met the other folder's content. The document is cleared when the open file
  closes.

## What 0.5.0 adds

A project can be a group of local folder roots, and the view now learns that:
`pi.workspace.get()` and the `workspace:changed` event carry `projectId` and
`roots` (`{ path, name, primary }[]`, group order, primary first) beside the
unchanged `path` / `name`. The folder name in the view's header becomes a switcher
when the group holds more than one folder, and the choice is remembered per project
in the view's own `prefs.projectRoots` — it never changes the workspace, the agent's
tool roots, a session's primary path or project instructions.

The containment base is still exactly one registered root at a time, never the
union of the group: listing, reading, writing, search and SQLite all resolve against
the selected folder, with the same symlink and junction refusals and the same
credential deny list. An absolute path the host asks this view to open that lies
under another folder of the same project switches the base to that folder first and
is then resolved relative to it — which is what lets a chat file reference that
completes into a sibling folder open in the view instead of as an external file.

## What 0.4.0 adds

The host can hand a contributed view one file to show: the reference travels as
the view entry URL's `piViewOpen` query parameter on creation, and as the
`view:open` preload event once the view is loaded. A chat file reference uses
that to open in this view instead of the host file tab, and the view collapses
its own left file list when the host asks it to show a file. The view also
accepts absolute paths outside the project root — the session scratch and
attachment stores the host itself picked — which is why its `safetyNotes`
discloses that exception instead of claiming the project-root containment still
covers everything it reads.
