# Delegate panel mounted-row check

`scripts/e2e-transcript-event-panel.mjs` bundles
`scripts/e2e/transcript-event-panel.tsx` against the working checkout and
runs it in an isolated hidden 1400x900 Electron window with the
application's real stylesheet (Vite + Tailwind, as in
`e2e-composer-agent-layout.mjs`). It is the panel counterpart of
`e2e-transcript-event-workload.mjs`, reduced to one contract: **the loaded
history stays complete while the rows actually mounted in the delegate
panel stay under a fixed cap.**

Run (repository root; after `pnpm build:js`):

```bash
node scripts/e2e-transcript-event-panel.mjs --page-rows 500 --json /path/to/out-500.json
node scripts/e2e-transcript-event-panel.mjs --page-rows 3500 --json /path/to/out-3500.json
```

Synthetic data only: a stubbed `session.get` answers one bounded
delegation-scoped page (500 or 3500 rows) plus live selected/sibling rows.
Temporary profiles/bundles live under `$PI_SCRATCH_DIR` (or the OS temp dir)
and are removed afterwards. No host, provider, user profile, or running
Desktop instance is touched.

## Contract

For both page sizes, with the panel open (closed runs are the contrast):

| Check | Rule |
| --- | --- |
| Loaded history | `data-hydration-loaded` stays ≥ page rows + context/live rows |
| Mounted rows | rows inside `.subagent-transcript-list` matching the production selector `.message-row, .tool-row` are `> 0` and `≤ 200` — the same fixed cap at 500 and 3500 |
| Observable | no list, zero mounted rows, or a missing/blank live tail row fails; the check never passes on an unobserved panel |
| Current content | the live selected row shows the final streamed token and, after scrolling to the bottom, intersects the finite (~761px) panel viewport with its bottom edge inside it |
| Isolation | streaming the sibling agent causes zero panel mutations and zero scoped reads |
| Main transcript | stays virtualized (rendered rows far below its 1427 background rows) |

The mounted cap is independent of history length and of any hydration
attribute: `mounted` is counted from the real DOM, not trusted from
attributes, and the probe does not wait for all loaded rows to mount. Frame
latencies and CDP Task/Script/Layout/heap/nodes per scenario are reported
in the JSON for comparison; they are never gated.

## Comparing a change

Run both page sizes before and after. A red `mountedRowsBoundedFixedCap`
with `loaded` intact means too much history is mounted; a red
`tailObservableAndReadable` means the window dropped the current content.
If production row roots change (`SubagentTranscriptRows`), update
`ROW_SELECTOR` in the launcher and probe together — an unrecognized
selector must fail loudly (zero rows observed), not pass.
