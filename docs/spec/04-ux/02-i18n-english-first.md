# 02. i18n (English-first)

## 1. Policy

PI-Desktop is a global product.

- **Default locale:** `en`
- **Supported shell locales:** `en` and `zh-CN` — the only shipped shell
  catalogs, product changelog catalogs, and packaged Electron/Chromium locale
  packs
- **Source language:** English
- **Authoring language for specs/UI/source strings:** English
- `zh-CN` is a translation of the English sources; English is also the
  fallback for every other OS language
- The supported-locale reduction, the OS-tag mapping, and the compatibility of
  stored preferences are recorded in ADR 0345 (D674)

## 2. Framework requirements

UI must use **i18next + react-i18next** (D012).

Rules:

1. No hard-coded user-facing English sentences scattered without IDs long-term
2. Every visible string has a stable key
3. Locale switch must not require code edits
4. Every shipped locale has the same flattened key set as English
5. Interpolation variable names and sets match across every locale
6. Dates and times use the active application locale rather than the host default
7. Electron application-menu custom labels and renderer window controls
   consume catalog keys; native role labels may use Electron/OS localization
8. The shipped-locale set is one shared fact: the renderer registry, the
   product changelog catalogs, and the packaged Electron locale packs follow
   `en` + `zh-CN` together (§3.1)

Canonical thinking-level values are an intentional exception to the visible
string rule: Composer, model-configuration, and delegation surfaces render
the protocol values `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and
`max` directly. These stable technical values must not be added to locale
catalogs or translated.

## 3. Catalog structure

```text
packages/i18n/src/locales/
├── en/index.ts
└── zh-CN/index.ts
```

The English catalog is the source type for the translated catalog. A registry
in `packages/i18n` lists every shipped locale (id, native name, English name).
Catalog parity and interpolation parity are enforced across every shipped
locale by automated tests. Adding a supported locale is a catalog file plus a
registry row; the language picker reads that registry.

### 3.1 Locale resolution and stored preferences

English is the source catalog, the default, and the fallback.

- Auto resolves the OS locale through the main process (`app.getLocale()`).
  Every Chinese tag — `zh`, `zh-CN`, `zh-Hans`, `zh-SG`, `zh-TW`, `zh-Hant`,
  `zh-HK`, `zh-MO` — resolves to `zh-CN`; every other tag resolves to `en`.
- An explicit stored selection resolves through the same table: a stored
  `zh-TW` reads `zh-CN`, and a stored id that is no longer shipped (`tr`,
  `de`, `es`, `fr`, `ko`, `pt-BR`) reads `en` regardless of the OS locale.
- Resolution is a read-time normalization of the stored value. Old persisted
  ids remain readable wherever `AppSettings.language` was stored; the app
  does not migrate, rewrite, or delete the stored preference, and the picker
  presents the effective locale for it. Selecting an option stores one of the
  shipped ids.
- With two shipped locales the language picker lists Auto, English, and
  简体中文 only; a removed locale never reappears as an option.

## 4. Key conventions

```text
domain.section.item
```

Examples:

- `chat.composer.placeholder`
- `settings.providers.add`
- `plugins.permissions.fs.write`
- `errors.tool.denied`
- `composer.mode.agent`
- `composer.mode.plan`
- `plan.approval.title`
- `plan.approval.artifactPath`
- `plan.approval.openArtifact`
- `plan.approval.approve`
- `plan.approval.reject`
- `plan.approval.permissionAutoWarning`
- `settings.shell.default`
- `settings.shell.unavailable`
- `errors.COMMAND_SHELL_CHANGED`
- `errors.COMMAND_SHELL_INVALID`
- `errors.SHELL_NOT_FOUND`
- `errors.PLAN_ARTIFACT_WRITE_FAILED`
- `errors.PLAN_EXECUTION_INTERRUPTED`
- `errors.PLAN_REQUIRES_INTERACTIVE_SESSION`

## 5. Non-UI language surfaces

Also English-first:

- docs/spec
- ADRs
- commit messages
- issue/PR templates
- plugin example docs
- command titles in core product

Plugin identity (`manifest.i18n`) is host-resolved (ADR 0267). Plugin-owned UI
localizes from the host locale (`pi.app.getLocale`, ADR 0280). English remains
required for flat identity fields. The plugin identity contract stays `en` +
`zh-CN`: every Chinese shell locale is normalized to `zh-CN` before it reaches
plugin surfaces, English stays the contract fallback, and plugins are not asked
to publish translations for any other shell locale.

## 6. Acceptance

1. App boots in English on every non-Chinese OS language and in Simplified
   Chinese on any Chinese OS language
2. English and Simplified Chinese catalogs exist, with English as the source
3. Switching architecture supports additional locales; a shipped locale is a
   catalog plus a registry row, not a picker rewrite
4. No Chinese hard dependency in core UI path
5. Catalog tests reject missing keys or mismatched interpolation variables
6. Import, Projects, and Temporary sessions expose localized visible and
   accessible labels in every shipped locale
7. macOS system-menu custom commands and Windows/Linux window controls expose
   localized labels in every shipped locale
8. Boot splash and renderer crash chrome use catalog keys (`app.starting`,
   `app.shellName`, `app.tagline`, `app.uiCrashed`); project, temporary-session,
   and no-session empty-home hero titles/subtitles are translated in every
   shipped locale
9. User-visible catalog copy prefers plain product language over internal
   engineering terms (`host`/`backend`/`repo refresh`/`workspace` where the UI
   already says project). Status, empty states, errors, and setup hints explain
    what happened and what to do next (D149)
10. Primary-Agent selector, Bash/Auto mutation warning,
    shell catalog/unavailable state, and fail-closed recovery
    have matching keys in every shipped locale; no Chat operating-mode key or
    command is shipped. *(Historical — D670 / ADR 0343: Agent/Plan/Goal selector,
    contract states, approval-mode actions, and Plan/Goal error codes removed.)*
11. A stored language id from a removed locale resolves safely with no
    migration — `zh-TW` to Simplified Chinese, and `tr` / `de` / `es` / `fr` /
    `ko` / `pt-BR` to English independent of the OS locale — while the picker
    lists only Auto, English, and 简体中文
