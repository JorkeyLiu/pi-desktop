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

## Keyboard latency phase (same run, panel open)

After the five scenarios, the probe mounts the real `useComposerDraft` +
`ComposerInput` pair (the `composer-caret.tsx` pattern) and types 20
distinct characters per condition through real Chromium keys
(`webContents.sendInputEvent`: keyDown+char+keyUp, one key at a time):

| Phase | Background applied before each key |
| --- | --- |
| `idle` | none |
| `own-stream` | 3 deltas to the selected agent (`sel-live`, 60 total) |
| `sibling-stream` | 3 deltas to the sibling agent (`sib-live`, 60 total) |
| `tool-intensive` | one real `tool_start`/`tool_end` pair (`Read`, 20 pairs) |

Per key the JSON records three clocks, never conflated: main-process issue
wall time (`issuedAtMs`, stamped just before `sendInputEvent`), page
keydown-capture time (`keydownSeenAt`), first rAF-callback execution time
at which the typed character is present in the editor (`visibleAt`, stamped
with `performance.now()` inside the callback — the rAF argument is the
frame-start time and can precede a mid-frame keydown), and the following
rAF (`nextFrameAt`). `issuedToVisibleMs` converts page time to wall time via
`performance.timeOrigin` on the same machine. Reported per phase (nearest-rank,
no interpolation): `issuedToVisible`, `keydownToVisible`, and
`visibleToNextFrame` P50/P95/P99. Times are **reported, never gated**.

Deterministic assertions instead: 20/20 samples per phase with all stamps
present and ordered (`keydown ≤ visible < nextFrame`, issued→visible ≥ 0),
final editor draft exactly equals the typed characters, own-stream text
reached the selected live row, sibling-stream made zero panel mutations and
zero scoped reads, and tool-intensive applied exactly 20 starts + 20 ends.

Process/CPU/memory, per phase in the JSON: existing CDP `Performance`
metrics for the renderer (Task/Script/Layout/RecalcStyle durations;
`JSHeapUsedSize` is the renderer JS heap, **not** RSS) plus Electron
`app.getAppMetrics()` grouped by process type (Browser/Renderer/Utility/…):
Electron-reported CPU percent (mean/max over sampled instances) and
reported memory KiB / working-set KiB summed per type, before and after.
These are instantaneous OS/Electron samples, not interval-accurate CPU
accounting.

Scope limits: synthetic events only, in-process store, hidden window. Still
missing (needs a real host/agent): IPC/host round-trip time, real
provider-stream cadence, cross-process scheduling under a real agent
runtime, and production `Composer` shell (menus, attachments, streaming
stop button) rather than the real `ComposerInput` + draft hook used here.

## Comparing a change

Run both page sizes before and after. A red `mountedRowsBoundedFixedCap`
with `loaded` intact means too much history is mounted; a red
`tailObservableAndReadable` means the window dropped the current content.
If production row roots change (`SubagentTranscriptRows`), update
`ROW_SELECTOR` in the launcher and probe together — an unrecognized
selector must fail loudly (zero rows observed), not pass.
