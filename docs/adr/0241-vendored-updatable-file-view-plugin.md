# ADR 0241: Ship the file view as a vendored, updatable plugin

- Status: Accepted (supersedes ADR 0105; issue #304). Amended: the bundled copy
  is now a locally maintained revision built from vendored source (decision 7)
- Date: 2026-09-13
- Deciders: PI-Desktop core
- Related: [ADR 0104](0104-plugin-contributed-work-panel-views.md) ·
  [ADR 0105](0105-files-as-a-bundled-plugin.md) ·
  [ADR 0109](0109-open-files-with-the-os-associated-application.md) ·
  [ADR 0111](0111-reveal-files-in-file-manager.md) ·
  [ADR 0169](0169-classified-file-preview-and-live-workspace-events.md) ·
  [07-plugins/07-plugin-marketplace](../spec/07-plugins/07-plugin-marketplace.md)

## Context

The bundled `pi.files` view (ADR 0105) browsed and previewed the workspace and
nothing else: no editing, no image, CSV, JSON, or SQLite surface, and a line cap
on text preview. Anything more than looking at a file meant leaving the app.

`pi.file-manager` is a third-party plugin that covers exactly that surface on the
same public channel — `contributes.views`, a sandboxed page over
`pluginBridge`, `ui.view` plus `fs.read` with root `workspace` and scope `**`,
no host-only capability. It is also published through the official marketplace.

Shipping it raises two questions this ADR answers: how the editor's writes are
mediated, and how a copy inside the application stays consistent with the copy
in the marketplace.

Two shipped defects changed that answer. When the host asked the view to show a
file it also collapsed the left file list, and if the file then failed to open —
typically right after a project switch — the pane showed nothing but a search
hint; the only way back was the same small toolbar toggle that had just
collapsed the list, which is easy to miss on an otherwise empty surface. The
same stale-project window opened a same-named file of the previous project,
which the next poll then cleared away. Fixing either by editing the shipped
bundle would have left an opaque artifact with no source, so the copy is now
maintained from vendored source and rebuilt. It also gains one capability the
default install lacked, copying the open file's full text, which needs only the
pre-existing `clipboard.write` permission.

## Decision

1. The bundled file view is `pi.file-manager`, vendored into
   `apps/desktop/resources/plugins/`. Its base is upstream release 0.5.2
   (commit `d36ebe9f`); since the `0.5.3-pi.1` local revision the shipped bundle
   is built from the React source vendored in `views-src/` — source, lockfile,
   build configuration, and the upstream offline verify harnesses — instead of
   being copied from an upstream artifact. The copy is therefore a deliberately
   maintained local variant and is **not** byte-identical to any upstream
   release. `UPSTREAM.md` records the base tag and commit, per-file provenance,
   checksums, a digest over the vendored source, and the command that reproduces
   the bundle. `pi.files` is removed, and a build that stops shipping a bundled
   plugin leaves no orphan registry row (ADR 0104).
2. It declares `ui.view`, `fs.read` (`root: workspace`, `scope: ["**"]`), and
   `clipboard.write`, which the copy action needs. All three are public SDK
   permissions and are granted to a bundled manifest when the host loads it; this
   host has no first-use confirmation step for `clipboard.write`, and none was
   added for this. The write uses the pre-existing `clipboard.writeText` panel
   channel: `plugin-runtime.ts` dispatches it to `api.clipboard.writeText`, which
   asserts `clipboard.write` and audits the write. There is no new host clipboard
   API, no `clipboard.read` permission, and nothing is read back from the
   clipboard. The page remains sandboxed and reaches the host only through the
   public bridge.
3. Editing writes are the plugin's own: its host process keeps the path jail,
   atomic writes, `mtime`/size conflict detection, and the write audit. The host
   permission gateway does not mediate them. A manifest cannot express a
   whole-tree write, and this host does not sandbox a plugin process's `fs`
   access to begin with, so bundling the plugin grants no capability a
   third-party plugin does not already have. The boundary is stated in the
   manifest's `safetyNotes` and is part of why this record exists.
4. **Bundled means default and non-removable, not frozen.** A bundled plugin
   cannot be uninstalled, but it can be updated from the marketplace, and that
   update survives the next launch:
   - `sync_builtin` keeps an installed row whose source is not `builtin` for as
     long as this build does not ship a *strictly newer* version. An app update
     still reaches a user who never installed anything, and a stale install
     cannot pin the plugin.
   - `uninstall` refuses by id against the set of plugins this build ships,
     rebuilt from disk on every launch. An updated bundled plugin stays
     uninstallable, and a plugin this build stops shipping becomes removable
     again.
5. A catalog version is offered as an update only when it is strictly newer than
   what is installed. Equality is not an update, and an older catalog entry is
   not one either — it would be a downgrade wearing the update affordance.
6. The panel title is the manifest's localized title, as for any plugin. The
   renderer does not carry a label for it, and no view id is hardcoded.

7. **Local source maintenance.** The vendored copy is maintained by editing the
   checked-in `views-src/` source and rebuilding `views/assets/index.js`, not by
   carrying a patch against an upstream artifact. Its version is a local
   revision (`0.5.3-pi.1`): above the base release and below the next stable
   release, so the strictly-newer rule in item 5 still offers a future upstream
   0.5.3 as an update, and that update legitimately supersedes the local
   revision. The catalog entry and its upstream URL are unchanged.

## Consequences

- The work panel's file surface starts as a vendor copy, so the application's
  own release cycle does not decide when the view improves; upstream releases
  do, and users can take them without waiting for an app update.
- It is also maintained locally where a shipped defect cannot wait: a pane left
  empty by a host open request must offer its own way back rather than depend on
  the user finding the toolbar toggle that collapsed the list, and the fixes for
  that are made in the vendored source and rebuilt. The "vendor copy" and
  "locally maintained" positions coexist — the base is upstream, the revision is
  ours, and an upstream release supersedes it.
- Maintaining the copy is a deliberate act: `UPSTREAM.md` records the base
  release, the local revision, per-file provenance and checksums, a digest over
  the vendored `views-src/`, and the rebuild command. Reproducing the bundle from
  that source and comparing it with the recorded checksums is what proves the
  artifact; the source digest is a provenance record over the checked-in source,
  not a build check. `apps/desktop/test/bundled-plugins.test.mjs` recomputes that
  digest and pins the version ordering, so a silent source edit or a half-done
  re-sync fails the test.
- The clipboard capability adds no host surface: `clipboard.write` is a
  pre-existing public permission, writes flow through the existing
  `clipboard.writeText` panel channel with its permission assertion and audit,
  and the view never reads the clipboard. `clipboard.write` is granted to the
  bundled manifest at launch — the host has no first-use confirmation step —
  and the permission matrix says so.
- "Cannot be uninstalled" is now separate from "came from `resources/plugins`".
  `PluginSummary.bundled` carries that distinction; it is recomputed on every
  launch and defaults to false in registries written before it existed.
- The marketplace keeps listing a bundled plugin and offers its updates. That
  entry is the supported path for a newer version, not a confusing duplicate.
- A plugin the user updated keeps a marketplace/`local` source while remaining
  bundled. Anything that reasons about `source == "builtin"` must not be used to
  answer "is this protected" — see the registry rules above.
- The bundled view's filesystem reach is the plugin's own; a defect in the
  plugin's path jail is not caught by the host gateway. This is the same trust
  position as any installed plugin, taken deliberately in exchange for a
  capable, updatable file view.

## Alternatives considered

### Reimplement the missing viewers and editing in `pi.files`

Rejected: it duplicates a maintained third-party plugin, and the line cap,
media viewers, structured viewers, and SQLite browsing are a large surface to
keep in the host. The public channel exists so first-party surfaces do not have
to live there.

### Bundle it read-only and leave editing to the marketplace copy

Rejected: the same plugin cannot offer two capability levels without forking it,
and a read-only default would leave the most common request — change this line —
unanswered. The write path is unchanged either way.

### Let the bundled copy always win, with no updates

Rejected: a user could then only get a newer upstream release by updating the
application, which defeats the point of vendoring a published plugin. The
strictly-newer rule keeps both directions honest.

### Hide the marketplace entry for a bundled id

Rejected: the entry is where a newer upstream release is published. Hiding it
would remove the update path this ADR establishes.

### Keep the upstream artifact and carry a local patch against it

Rejected: the shipped bundle would stay an opaque artifact, the patch would have
to be re-expressed on every upstream release, and a silent edit to the built
file would be invisible to review. Vendoring the source keeps the change
reviewable, lets the upstream verify harnesses run against the local revision,
and makes the rebuild reproducible; a patch registry would add a second source of
truth for the same bytes. Editing the built bundle directly was rejected for the
same reason.
