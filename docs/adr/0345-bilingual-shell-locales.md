# ADR 0345: English and Simplified Chinese shell locales

- Status: Accepted
- Date: 2026-12-01
- Decision owners: PI-Desktop desktop/i18n maintainers
- Related: ADR 0009, ADR 0160, ADR 0182, ADR 0183, ADR 0185, ADR 0306, ADR 0267, D314, D346, D349, D605, D674, E2E-091

## Context

The desktop shell shipped nine locale catalogs — `en`, `zh-CN`, `zh-TW`, `tr`,
`de`, `es`, `fr`, `ko`, and `pt-BR` — and a matching product changelog catalog
and Electron locale pack for each of them (ADR 0160 / 0182 / 0183 / 0185 /
0306). Every release had to update and review shells, release notes, and
packages in nine languages before tagging, and most of those catalogs had no
maintained translator behind them, so "complete catalog" mostly meant a
one-time machine translation that nobody kept current.

English is the source catalog and the authoring language (ADR 0009), and
Simplified Chinese is the one translated catalog the product keeps maintained.
The other seven languages added release and parity work without adding an
actively maintained translation.

## Decision

1. `en` and `zh-CN` are the only shipped shell locales. The renderer registry
   lists both with their native names (English and 简体中文), the language
   picker lists Auto, English, and 简体中文, and only those two shell catalogs,
   changelog catalogs, and Electron/Chromium locale packs ship.
2. English stays the source catalog, the default, and the fallback for every
   other OS language.
3. Every Chinese OS tag — `zh`, `zh-CN`, `zh-Hans`, `zh-SG`, `zh-TW`,
   `zh-Hant`, `zh-HK`, `zh-MO` — resolves to `zh-CN`; every other tag resolves
   to `en`.
4. Stored `AppSettings.language` values written for a removed locale stay valid
   without a migration: `zh-TW` resolves to `zh-CN`, and `tr`, `de`, `es`,
   `fr`, `ko`, `pt-BR` resolve to `en` regardless of the OS locale. Resolution
   is read-time normalization; the app does not rewrite or delete the stored
   value, and the picker presents the effective language instead of an option
   for a locale that no longer ships.
5. The framework and its checks do not change: i18next + react-i18next stay,
   catalog and interpolation parity are still enforced across the shipped
   locales, and the plugin identity contract remains `en` + `zh-CN`
   (ADR 0267). Plugin surfaces receive `zh-CN` for every Chinese OS language and
   `en` for every other language, and locale blocks already declared by
   installed plugins are not pruned.

## Consequences

- Users whose OS is in any Chinese language get a translated shell; every
  other OS language gets English. Traditional Chinese users read the
  Simplified Chinese catalog rather than English, because there is no second
  Chinese script catalog.
- Existing explicit selections keep working: a stored `zh-TW` opens in
  Simplified Chinese, and a stored removed non-Chinese id opens in English even
  when the OS locale is Chinese. Storage is untouched, so a later decision to
  ship a removed locale again needs only its catalog, registry row, and
  resolution entry.
- Release work shrinks to two catalog review passes, two changelog tables, and
  two packaged locale packs.
- Plugin authors lose nothing they were required to provide: the contract was
  already `en` + `zh-CN`, and no installed plugin locale data is removed.

## Alternatives

- Keep nine catalogs and only shorten the picker: rejected, because the
  hand-maintained catalogs, changelog tables, and locale packs — not the picker
  rows — are where the release burden lives.
- Keep `zh-TW` as a third catalog and fall only the non-Chinese languages back
  to English: rejected, because maintaining two Chinese script catalogs doubles
  the translation work for one language when the Simplified Chinese catalog is
  the one that stays current.
- Migrate or clear stored removed ids: rejected, because read-time
  normalization preserves what the user chose, needs no schema change, and
  cannot fail on an old profile.
