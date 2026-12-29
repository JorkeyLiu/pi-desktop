# scripts

Repository automation. Every script here is invoked from a `package.json`
script, from a GitHub workflow, or by hand during a release; the alias column
gives the invocation the rest of the documentation quotes.

## Release gates

These are the checks that block a release. `release.mjs` runs the
release-documentation gate itself and refuses to tag while any version surface
disagrees, so a green `check:release-docs` is a precondition, not a substitute.

| Script | Alias | Purpose |
|---|---|---|
| `release.mjs` | `node scripts/release.mjs <version> [--tag]` | Bump every workspace version surface, commit, and optionally create the `vX.Y.Z` tag the Release workflow builds from |
| `check-release-docs.mjs` | `pnpm check:release-docs` | Verify the models.dev catalog, changelog and test list, `APP_VERSION`, workspace versions, Cargo versions, and both README release lines agree |
| `check-marketplace-catalog.mjs` | `pnpm check:marketplace -- --url <url> --plugin <id>` | Marketplace catalog preflight; rejects a version record missing a checksum, package URL, size, or permissions, and a catalog `author` that is not a string |
| `check-style-tokens.mjs` | run by the desktop `lint` script | Fail renderer styles that hardcode values instead of design-system tokens |

## Packaging

| Script | Alias | Purpose |
|---|---|---|
| `notarize-and-staple-macos-release-dmg.sh` | `scripts/notarize-and-staple-macos-release-dmg.sh [release-dir]` | Submit the single DMG a native macOS job produced to Apple's notary service (`xcrun notarytool submit --wait`), require `status: Accepted`, then attach and validate the ticket (`xcrun stapler staple` / `validate`); run by the Release workflow when `sign_macos` is set. electron-builder only notarizes the `.app`, so the DMG needs this separate submission |
| `macos-stapler-retry-shim.sh` | injected by `macos-signing-watchdog.mjs` when `PI_STAPLER_MAX_ATTEMPTS` is set | Retry only `xcrun stapler staple` up to the configured bound; all other `xcrun` commands pass through unchanged |
| `verify-macos-release.sh` | `scripts/verify-macos-release.sh [release-dir]` | Fail unless the one `PI-Desktop.app` and DMG under the release directory are Developer ID-signed, notarized, and stapled; run by the Release workflow after stapling |
| `macos-signing-diagnostics.sh` | `scripts/macos-signing-diagnostics.sh [--require-identity]` | Print the non-secret signing baseline before packaging (system, `codesign`, keychain identities/list/default, Xcode notary tools, Apple timestamp reachability). Informational by default, because the Developer ID identity is imported from `CSC_LINK` during packaging; `--require-identity` makes a missing Developer ID fatal |
| `macos-bundle-inventory.mjs` | `node scripts/macos-bundle-inventory.mjs <app-or-release-dir>` | Count what the signing phase has to touch: entries, Mach-O binaries, `.dylib`/`.node`/frameworks/nested bundles, per-directory cost, and the largest binaries (`signing-candidates`). Informational; run after every macOS package build |
| `macos-signing-watchdog.mjs` | `node scripts/macos-signing-watchdog.mjs [options] -- <command>` | Run a long silent phase (`electron-builder` signing, `notarytool submit --wait`) with a heartbeat, phase tracking, stall diagnostics (last file, `ps` state, codesign log tail), per-file codesign timings, optional bounded app stapler retries, and a hard timeout that fails instead of hanging; it forwards the child output and exit code unchanged and redacts `CSC_KEY_PASSWORD`/`APPLE_APP_SPECIFIC_PASSWORD`/`CSC_LINK` values plus `--password` arguments |
| `macos-codesign-shim.sh` | used by `macos-signing-watchdog.mjs` | PATH shim that timestamps every `codesign` invocation and then executes the real `codesign`; inert unless `PI_CODESIGN_LOG` is set |
| `export-linux-asar.mjs` | `node scripts/export-linux-asar.mjs` | Copy the Linux `linux-unpacked/resources/app.asar` into the versioned release asset used for system-Electron repackaging |
| `build-desktop-release.mjs` | called by the desktop `dist` / `dist:mac` / `dist:win` scripts | Build the native runner target without publishing; applies the published Electron checksums of the installed `electron` package so a cached Electron zip is validated without downloading the release manifest, and Windows runs separate NSIS and ZIP passes and stamps their updater distribution metadata |
| `electron-artifact-checksums.mjs` | imported by `build-desktop-release.mjs` | Read the installed Electron release's published artifact checksums and the desktop package's static builder config, and generate the temporary electron-builder configuration that carries them |
| `check-linux-host-glibc.mjs` | `node scripts/check-linux-host-glibc.mjs [bin]` | Fail a Linux host-core binary whose needed glibc is above 2.35 |
| `make-icon.py` | `python3 scripts/make-icon.py` | Derive the package PNG, the macOS tray template, and the iconset/ICNS from the canonical PNG |
| `publish-screenshots.py` | `python3 scripts/publish-screenshots.py` | Publish documentation screenshots |

## Development

| Script | Alias | Purpose |
|---|---|---|
| `dev-electron.mjs` | `pnpm dev`, through `predev` | Launch Electron against the dev server. On macOS it builds and reuses the fingerprinted branded host bundle under `.cache/electron-dev/` |

## Node test process lifecycle

Node's built-in runner does not own its test children robustly: if the
runner is SIGKILLed its test child is reparented and keeps running, and
`--test-timeout` can report a timeout while the runner and child stay alive
(baseline evidence below). Supported Node test commands therefore run
through a bounded shared owner instead of bare `node --test`. This is a
small lifecycle owner, not a general test framework, and it deliberately
does not wrap Vitest, cargo, live Electron E2E scripts, or the
`pi-patch-hash` CI check.

| Script | Alias | Purpose |
|---|---|---|
| `run-node-tests.mjs` | `node scripts/run-node-tests.mjs [--timeout-ms=N] [--kill-after-ms=N] [--] <node test args...>` | Owner CLI adopted by the supported Node test entries: the root `node --test` script entries (`test:e2e:jev` Node part, `test:e2e:heavy-session:failure-paths`, `:recorder-model`, `:test`, `test:e2e:heavy-session-product:test`, `test:e2e:oauth-retry`, `test:e2e:settings-inline-import`, `test:e2e:plugin-fetch-redirect`, `test:resource-lifecycle`) and the desktop `test` script (`node ../../scripts/run-desktop-tests.mjs`, which runs the parallel suite via one extglob excluding `chat-links-performance.test.mjs` and then that test alone, each through this owner; explicit file arguments run only those files once). It forwards all Node test arguments, preserves runner stdout/stderr and the runner's actual exit result, forwards SIGINT/SIGTERM/SIGHUP as a cancellation, detects loss of its invoking parent (bounded ppid poll), and spawns the independent supervisor below (POSIX only; on `win32` it instead directly spawns `process.execPath` with the forwarded test args — `stdio: "inherit"`, `shell: false`, `detached: false`, `NODE_TEST_CONTEXT` stripped — preserves the child's exit code, or `128+signum` where the child reports a signal, and forwards SIGINT/SIGTERM/SIGHUP once to that direct child, with a repeated signal forcing only the owned direct child). Owner options may also come from `PI_NODE_TEST_TIMEOUT_MS` / `PI_NODE_TEST_KILL_AFTER_MS`. Defaults: 1,800,000 ms (30 min) finite monotonic wall budget, 3,000 ms SIGTERM grace before SIGKILL. Exit mapping: runner code/signal unchanged (`128+signum` for signalled runners), wall/parent-loss/owner-loss = 124, signal cancel = `128+signum`, invalid config (including any timer above 2,147,483,647 ms, the timeout+supervisor-cleanup-bound(kill-after)+10 s safety sum above that bound, or a present-but-invalid `PI_NODE_TEST_TIMEOUT_MS`/`PI_NODE_TEST_KILL_AFTER_MS`) = 2 before launch, on every platform |
| `run-node-tests-supervisor.mjs` | spawned by `run-node-tests.mjs` only | Independent supervisor process (IPC-linked to the owner). It spawns the runner in its own POSIX process group/session and holds a PGID lease: the leader pid from `spawn()` plus pid+start-time records for group members adopted by continuity: while a verified member is present, while the established lease has never been observed empty, or via one-shot runner-close adoption (consumed by the first successful post-close inventory and never overriding an observed-empty lease) — so a same-group child spawned between inventory polls that outlives the runner is still adopted and reaped. Inventory results are tri-state (unknown / empty / present): present-but-unadopted members are never treated as an empty group and never signalled. It signals only individually re-verified lease pids (pid+pgid+start rechecked immediately before each signal), never `-pgid`, never by process name or process-table heuristic, and never signals a PGID after an observed-empty inventory ended the lease, so a reused PGID is not killed. Inventory failure is distinguished from an empty group: bounded retries, then fail-closed cleanup of individually re-verified known pids only (nothing is signalled if re-verification is impossible). Steady state is cheaper than discovery: the 250 ms interval re-checks only the leader plus already-known lease pids with a targeted, chunked (64 pids) `ps -o pid=,pgid=,lstart= -p <ids>` — accepted by both BSD ps (macOS) and procps (Linux); `ps -g` is never used — instead of enumerating the whole process table four times a second. A targeted scan can never conclude the group is empty and never signals: an unknown result or any pid/pgid/start mismatch stays `unknown`, changes nothing, and is fail-closed. Whole-table inventory is reserved for decision points (the initial refresh, runner close, and the termination/final sweeps, with their existing bounded retries), and every signal still re-verifies its single pid immediately beforehand. The owner likewise never blind-kills the leased pgid; its last resort requests supervisor-owned verified cleanup over IPC/SIGTERM and signals only the supervisor pid, and only after the supervisor has not exited for the full derived cleanup bound (kill-after + 90 s, exceeding the supervisor's ~kill-after + 54 s worst case of bounded ps retries, grace, final sweep and flush) since cleanup was first requested. It enforces the wall budget on its own monotonic timer (owner SIGKILL/SIGSTOP cannot extend or stall it), terminates the group on owner IPC disconnect, budget expiry, supervisor signals, stdout/stderr EPIPE, owner parent-loss, or runner exit with leftover group members (SIGTERM, then SIGKILL after the grace, then a further bounded wait), and exits only after that cleanup finishes (flush first). All of its timers/intervals are cleared on finish |

Guarantees (POSIX — macOS/Linux; on `win32` the owner is a direct
pass-through only, with the narrower contract below):

- Runner SIGKILL, owner SIGKILL/SIGSTOP, direct parent-loss of the owner
  CLI, signal cancellation, and wall-budget expiry of a TERM-ignoring
  worker (including descendants that stay in the group) all end with the
  leased group terminated and the supervisor exited.
- No `--test-force-exit` masking: output and the runner's real result are
  preserved; a hung worker is terminated by the supervisor, not hidden.

Limitations, explicitly:
- `win32` direct pass-through limitations (no POSIX guarantee applies):
  there is no process-group lease, supervisor, or orphan/leftover reap —
  descendants of the runner are not owned, tracked, or cleaned up if the
  runner or owner dies; the wall budget (`--timeout-ms`) and kill-after
  grace are validated (exit 2 when invalid, on every platform) but not
  enforced on this path, and there is no parent-loss detection. Signal
  forwarding reaches only the direct child (once; a repeat forces only
  that child), and Windows signal delivery itself is limited (e.g. a
  console Ctrl+C can reach the child directly as well). Exit codes are
  preserved; a signalled child maps to `128+signum` only where Windows
  reports one.
- Targeted steady-state scans discover no new pids: a same-group child
  spawned between the 250 ms targeted ticks is adopted only by the next
  whole-table scan, which runs at the initial refresh, at runner close,
  and throughout termination/final sweeps — i.e. at every point where a
  signalling decision is made. This is the deliberate cost trade: the
  steady tick is O(leader + known pids) instead of O(whole process
  table), while owned-only cleanup and lease safety are unchanged because
  no decision ever relied on the steady tick alone.

- If the supervisor itself is SIGKILLed (or every owner is), cleanup cannot
  run; no process can promise reaping after its own SIGKILL. The owner's
  last resort (IPC/SIGTERM request, then SIGKILL of the supervisor pid
  only after kill-after + 90 s of observed non-exit, beyond the
  supervisor's documented worst-case cleanup maximum) has the same
  residual if the supervisor must actually be SIGKILLed.
- Residual TOCTOU, narrowed but not zero: between an inventory snapshot,
  the per-pid re-verification, and `kill(pid)` a pid can in principle die
  and be reused; and a pgid emptied and reused entirely inside one
  poll/close window is indistinguishable from lease continuity. The
  windows are the small re-verify-to-kill gap and one poll/close interval
  (pid wraparound makes reuse inside them practically unreachable), and
  no `-pgid` signal is ever sent, so the blast radius is at most the
  single re-verified pid. After a successful inventory observes the group
  empty, continuity ends permanently (one-shot close adoption is consumed
  and gated off) and nothing under that pgid is ever adopted or signalled;
  present-but-unadopted members (e.g. a reused pgid) keep the lease in the
  non-empty tri-state, are polled only to the bound, and are left alone.
- If full process inventory (`ps`) stays unavailable through the bounded
  retries, cleanup is fail-closed: only known lease pids that still
  re-verify individually are signalled, and if none can be re-verified
  nothing is signalled (the run reports its timeout/cancel result with a
  diagnostic instead of guessing by pid, pgid, or name).
- A descendant that intentionally daemonizes or calls `setsid` leaves the
  leased group and is outside the lease by design; tracking it would need
  broader-than-owned heuristics, which this owner refuses to use.
- Processes in uninterruptible kernel sleep (D state) can delay the
  bounded termination wait; termination is still bounded and reports the
  timeout/cancel result.
- `scripts/e2e/wait.mjs` predicate deadlines are a separate concern and
  are not changed by this lifecycle fix.

Regression coverage is `scripts/tests/run-node-tests.test.mjs` (in
`pnpm test:resource-lifecycle`): deterministic real-process fixtures
synchronized by pidfile/heartbeat readiness (polling deadlines are outer
safety only, never pre-action sleeps) covering normal success/failure with
argument/exit/output forwarding, invalid-config / invalid-present-env /
timer-overflow (>2^31-1 ms) pre-launch failure (exit 2, fixture never
runs), runner SIGKILL (supervisor reaps, exit 137), owner SIGKILL (IPC-loss
reap), SIGINT (130) / SIGTERM (143) / SIGHUP (129) cancel, wall timeout of
a TERM-ignoring worker with descendants (124), owner SIGSTOP (supervisor
budget still fires), direct parent-loss where the outer CLI survives its
invoking parent, and runner-exits-with-long-lived-same-group-child
(pidfile-synchronized grandchild readiness; continuity adoption at runner
close reaps it and the runner's exit 0 is preserved), signal cancel of a
TERM-ignoring worker (supervisor cleanup completes first; the owner exits
143 through the supervisor-exit path, not after the worst-case bound), and
deterministic source-invariant tests pinning one-shot /
never-override-observed-empty close adoption with tri-state inventory and
the owner's derived SIGKILL fallback bound (kill-after + 90 s, validated
finite against the timer ceiling), the win32 direct pass-through branch
(validated config before the platform branch, inherited stdio,
forward-once signals with repeat forcing only the direct child), and the
targeted steady-state scan (250 ms known-pid `ps -p` only; full scans and
per-pid re-verification preserved at every decision point; targeted
unknown/mismatch fail-closed and never empty, never signalling). The
portable forwarding tests (success with name-pattern filtering, failure,
arbitrary exit code 42, invalid-config / invalid-env / timer-overflow
exit 2, and `NODE_TEST_CONTEXT` stripping) run on every platform — through
the supervisor on POSIX and through the pass-through on win32 — while the
POSIX process-group lifecycle scenarios skip on win32. A real observed-empty/reused-pgid
staging is not deterministically stageable (the runner leads its own
session, so nothing outside can join its pgid after it empties, and the
supervisor exits right after a close-time empty), and a full worst-case
ps-timeout cleanup would need a sabotaged `ps` and a ~90 s run; both
residuals are documented above rather than forced into flaky fixtures.
Each scenario records exact pids (owner, supervisor, runner, test child,
grandchild) and asserts all are gone — an exited supervisor under a
SIGSTOPed owner remains a zombie until the owner is reaped, which the
SIGSTOP scenario checks explicitly. The suite also contains the automated
RED characterization: the same hanging fixture under bare
`node --test` keeps its test child and grandchild alive after the runner
is SIGKILLed (cleaned up afterwards by exact-pid SIGKILL in `finally`).

Baseline evidence (pre-fix probe, scratch `baseline/SUMMARY.md` at
`b73379116`, Node v24.12.0, macOS, exact-pgid Python supervisor): the real
48-test heavy-operations suite completed normally in 8.5s; SIGKILLing the
runner orphaned the test child (reparented to pid 1, heartbeats 2→17);
`--test-timeout=1500` reported the timeout but the runner stayed alive
past a 12s wait with the child heartbeating until externally signalled.
The historical orphan processes recorded at ~348% CPU after Series 1
(`docs/performance/session-operation-isolation-evidence.md`) remain
**unproven** in cause: the probe proves the orphaning mechanism, not
that it happened historically, and the idle-heartbeat fixture cannot
explain CPU spinning. This fix removes the demonstrated defect class; it
does not claim a historical root cause.

## End-to-end

Run relevant task-candidate E2E from the task's working checkout, reusing
the provisioned host environment as required by `AGENTS.md`. `verify:ui:*`,
live providers, paid APIs, and the user's running desktop require explicit
request authorization. Use isolated profiles and deterministic local fixtures.
The scenarios are specified in
[the E2E test plan](../docs/spec/06-delivery/04-e2e-test-plan.md).

| Script | Alias | Purpose |
|---|---|---|
| `e2e-tool-admission.mjs` | `node scripts/e2e-tool-admission.mjs` | Isolated real-host tool admission: queued Bash burst leaves capacity for another session's Read/Write and recovers all counters |
| `e2e-smoke.mjs` | `pnpm test:e2e` | Protocol-level E2E against host-core, plus an optional live model |
| `e2e-transcript-cache.mjs` | `pnpm test:e2e:transcript-cache` | Isolated Host RPC regression for large transcript cache creation, append plus middle Task rewrite, legacy cache recovery, paging, message navigation, tool results, and process restart |
| `e2e/task-snapshot-groupcross.mjs` | `node scripts/e2e/task-snapshot-groupcross.mjs [--host-bin=<path>] [--out=<result.json>] [--keep]` | Isolated real-Host RPC regression for a Task snapshot sidecar whose live set exceeds the former 32 MiB scan ceiling: seeds 32 keys, cold-restarts, appends 200 accepted running updates to the still-running target then settles it, waits with no further RPC for the on-disk condition below the writer trigger (dead < 8 MiB or dead*2 < live; zero parse errors, complete schema-1 lines, every pair live), then requires the same bound before and after two cold restarts with exact effective state and, asserted only after the final Host shuts down, no worker stage temp/marker left behind (stage files recorded while the Host is live are not asserted; the persistent `.snapshots.lock` is expected, never counted); latencies and disk bytes are recorded, never asserted. Exit 0 pass / 1 fail / 2 usage, precondition, or disk-floor. Pure model coverage: `node --test scripts/e2e/task-snapshot-groupcross.test.mjs` (not a performance run) |
| `e2e-electron-boot.mjs` | `pnpm test:e2e:boot` | Electron boot probe |
| `e2e-provider-recovery.mjs` | `node scripts/e2e-provider-recovery.mjs` | Isolated desktop with a localhost fault-injection provider: socket failures, interrupted streams, Responses recovery, exhausted retries, Continue, and recovery across eleven real Read calls. Requires a built desktop/runtime and host binary (`PI_DESKTOP_HOST_BIN` when outside the checkout); retains screenshots and JSON under `.artifacts/issue-699/` |
| `e2e-settings-scroll.mjs` | `pnpm test:e2e:settings-scroll` | Production Settings component navigation, search anchoring, focus-on-mount, and scroll behavior |
| `e2e-composer-agent-layout.mjs` | `pnpm test:e2e:composer-agent-layout` | Offscreen Electron fixture that mounts the production `ComposerAgentPicker` and `SessionHoverCard` with production Tailwind CSS: portaled menu layer and viewport bounds, popup geometry above the trigger at 900px and 340px composer widths, open/close/`Escape`/focus return, selection carrying the session's provider, model, and thinking level, label painted before the menu opens, stale catalog replies discarded, catalog-event refresh, a Chinese display name, remembered Agent choices (global/builtin reuse across drafts and projects, project confinement, persisted reload, fresh-composer resolution, latest choice replacing a stale project pick, and existing-session precedence), and the hover card's shared Agent identity rule (localized builtin name in en and zh-CN, a user definition keeping its own name, the session's own project scope, and a late reply for a previous session discarded). The host `lib/api` and app store are fixtures; no provider, network, app instance, or database is used |
| `e2e-primary-agent-settings.mjs` | `pnpm test:e2e:primary-agent-settings` | Production `AgentPrimaryAgentsPage`, `PrimaryAgentEditorSheet`, `DefaultAgentRow`, `ComposerAgentPicker`, `AgentSkillsPage`, and `SkillEditorSheet` against a fixture `pi-desktop/primaryAgent/*` and `pi-desktop/skills/*` IPC host with production styles: explicit-global catalog while a project is open, localized builtin default label, explicit default change clearing remembered global/project picks while existing sessions stay untouched, project captured when the sheet opens, stored scope carried by the write, a null update or refused delete reported as a localized failure and never a success, stale reads discarded, group and search naming, Name/ID/Description/Body order for Agents and Name/Description/Body with no ID for Skills, one shared field shell with two-row 68px description textareas and field-local `aria-invalid`/`aria-describedby` errors, ID-only documents staying unnamed on load and body/id saves, user-only id↔name suggestions with a dirty-peer lock, inline same-scope and cross-scope duplicate handling, generic reveal/move/delete menu copy for both surfaces, reveal, toggle/override/reset/rollback with disabled rows excluded from the picker and saved selections intact, and save payloads including the Skill 128 KiB cap and project path. No host-core, database, provider, or app instance is used |
| `e2e-transcript-render.mjs` | `pnpm test:e2e:transcript` | Production transcript render boundaries, runtime status geometry, and deterministic smooth-text cadence |
| `e2e-heavy-session.mjs` | `pnpm test:e2e:heavy-session` (`:check` for static validation without Electron) | Phase-0 heavy-session integration benchmark: an independent deterministic producer in an isolated Electron main sends synthetic agent events over IPC to the real production store + `ChatTranscript`/`SubagentDock` renderer (real built CSS, fixed viewport, temp profile). Presets `quick`/`light`/`l3-text`/`l3-lifecycle`; opt-in `--overlay-head` (all HEAD-delta production sources) or `--overlay-head-file <path>` (exactly one tracked HEAD production source via the same overlay engine; mutually exclusive, fails closed on invalid/non-production paths, byte-identical selections, and unconsumed bundles); opt-in `--main-message-deltas N` rotates main assistant messages through real lifecycle boundaries (default 0 = legacy single-tail under the repaired mint-once delegation identity — the frozen oracle was rebased at that repair, see the producer-model row below); opt-in `--target-dispatches N` (default 0 = legacy all-live selection) fixes snapshot/child-end touches to the first N cached fixture scopes for renderer cache-growth soaks and requires mix task-start=0 (the L3 presets are honestly labelled L3-rows: 20,001 rows / 166 dispatches / 12 cached tabs but ~22MB fixture JSON, not the ~300MB exemplar). Per-event seq + cross-process wall-clock stages (emitted→handler→store→DOM-visible paint proxy), queue depth/oldest age, frames/longtasks, input probes, drain after send stops, and separated correctness vs provisional-budget evaluation (`--assert-budgets` opts into non-zero on budget exceedance). This slice is producer→Electron IPC→renderer only — NOT full Runtime→Host E2E; other stages are NOT MEASURED. See `docs/performance/heavy-session-validation.md` |
| `heavy-session-failure-paths.test.mjs` | `pnpm test:e2e:heavy-session:failure-paths` | Failure-path verification for `e2e-heavy-session.mjs` via real entries: `--check` producer probe + malformed-config rejection before any window, budget evaluator/exit-code decision on fixed JSON (over-budget or inconclusive DOM coverage + `--assert-budgets` ⇒ 2; measurement ⇒ 0), Electron main fault injection (`interval-throw` / `unhandled-rejection` / `hang-ready`) asserting structured non-zero exits with child/temp reaped, and F2 event-loss faults (`drop-child-end` / `corrupt-child-usage` / `drop-hs-snapshot`) proving every generated child-end/snapshot is store-verified. Provenance is a generated esbuild-metafile `sourceManifest`. Not a performance run |
| `heavy-session-single-file-overlay.test.mjs` | `node --test scripts/heavy-session-single-file-overlay.test.mjs` | Focused pure + real-CLI `--check` verification (no Electron/build) for `--overlay-head-file <path>`: exactly-one production-source selection, mutual exclusion with `--overlay-head`, traversal/docs/test/secret rejection, HEAD origin/hash recording, and fail-closed bundle verification when the selected file is unconsumed. Not a performance run |
| `heavy-session-producer-model.test.mjs` | `node --test scripts/heavy-session-producer-model.test.mjs` | Pure producer-model verification: default mode (`--main-message-deltas 0`, the formal short benchmark) payload streams match the frozen SHA-256 oracle per seed/mix, rebased at the mint-once delegation-identity repair (the superseded pre-repair hashes encoded a per-snapshot re-minted delegationId no real running delegate produces; they are invalid and must never be restored to pass — see the oracle comment in the test). Fixture row content is unchanged by that repair; only additive chain identity metadata (`latestDelegation`/`latestStartedAt`/`latestResumedFrom`) was exported for the producer's historical segments. Opt-in target-pool mode (`--target-dispatches N`) keeps every snapshot/child-end touch inside the first N scopes with an exact ledger and refuses task-start mixes; Turns formatting is differentially checked at 999..1,000,000 against an independent grouping oracle; opt-in rotation mode (`--main-message-deltas N`) emits real `message_end`/`turn_end`/user-followup/`turn_start`/`message_start` boundaries with consecutive seqs, unique message/turn ids, bounded per-segment bodies, and `beginFinish()` drain completion, with every segment's full content hash recomputed from wire deltas. Not a performance run |
| `heavy-session-recorder-model.test.mjs` | `pnpm test:e2e:heavy-session:recorder-model` | Pure (no-Electron) verification of `scripts/e2e/heavy-session-recorder-model.mjs`, the finalize-time attribution/aggregation owner for the heavy-session renderer's in-memory records: per-event rows (seq/kind/category/row+entity identity, emitted/handler-in/out/store/DOM clocks, `direct`/`superseded`/`missing`/`not-eligible` + `supersededBySeq`), per-kind/category stage summaries (delta-text / task-snapshot / task-start / terminal), and the legacy `cardVisible` aggregate (alias `cardVisibleAggregate` — a mixed-kind pool, not a per-card latency). Superseded effective latencies are upper bounds only; missing coverage stays fail-closed and paint remains NOT MEASURED. Not a performance run |
| `heavy-session-producer-model.test.mjs`, `heavy-session-recorder-model.test.mjs`, `heavy-session-terminal-ui.test.mjs`, `e2e/heavy-session-product.test.mjs`, `e2e/heavy-session-product-operations.test.mjs` (48 tests), `e2e/heavy-session-product-model-cap.test.mjs`, `e2e/heavy-session-product-sustained.test.mjs`, `e2e/taskflow-harness-seed-plan.test.mjs` | `pnpm test:e2e:heavy-session:test` (producer + recorder + terminal-ui, pure) and `pnpm test:e2e:heavy-session-product:test` (product + operations + model-cap + sustained + seed-plan, pure) | The regular pure-Node regression entries; neither starts Rust or Electron. The finer `test:e2e:heavy-session:failure-paths`, `:check`, and `:recorder-model` commands above keep their narrower purposes. `e2e/taskflow-harness-seed-rpc.test.mjs` is separate and explicit-only: `pnpm test:e2e:seed-rpc` (`node scripts/e2e/taskflow-harness-seed-rpc.test.mjs --go`, equivalent to the historic `PI_SEED_RPC_TEST=1 node --test ...`) runs the real Rust host against 7 fixture rows in isolated temp profiles (local fake, no real app/API); it needs an existing host binary (`PI_DESKTOP_HOST_BIN` or `target/debug/pi-desktop-host-core`) and is never part of the pure entries |
| `e2e-renderer-responsiveness.mjs` | `pnpm test:e2e:renderer-responsiveness` | Native Electron click, typing, session switching, disclosure, and scroll while an isolated child process streams large transcript deltas |
| `e2e-config-sync-multidevice.mjs` | `pnpm test:e2e:config-sync` | Four isolated host-core processes against a SigV4-validating local S3 fixture; covers credential opt-out, approvals, concurrent edits/conflict resolution, mapped skill resources, deletion, sync/backup restore, restart, password rewrap, encrypted storage and cleanup |
| `e2e-supervision.mjs` | `pnpm test:e2e:supervision` | Process supervision and restart behavior |
| `e2e-subagents.mjs` | `pnpm test:e2e:subagents` | Subagent registry over RPC, then through the real loader (D202) |
| `e2e-send-now-subagents.mjs` | `pnpm test:e2e:send-now-subagents` | Production Composer queue and Main IPC with real Rust Host/agent sidecar and a local SSE fixture; Send now wakes TaskWait, preserves two live delegates and reports, and retains ordinary FIFO input. Uses temporary HOME/data and accepts `PI_DESKTOP_HOST_BIN` for a reused Host binary. |
| `e2e-agent-live.mjs` | `node scripts/e2e-agent-live.mjs` | Live streaming chat through agent-runtime + host-core. Requires `PI_DESKTOP_TEST_API_KEY`, `PI_DESKTOP_TEST_BASE_URL`, and `PI_DESKTOP_TEST_MODEL` (no defaults), so it has no `pnpm` alias |
| `e2e-agent-organization-product.mjs` | `pnpm test:e2e:agent-organization` (`:check` for static self-validation without Electron) | Real-product Electron path for unified agent definitions + organization: built Renderer/Preload/Main/sidecar/Host/Rust/SQLite/Git in an isolated temp profile, agents and organization created only through the real Settings UI (verified across an app restart), loopback SSE fixture is the only model mock, provider seeded via Host RPC. Records explicit `NOT RUN` when the unified surface is absent from the built bundle instead of passing silently |

### Configuration-sync live S3 opt-in

Build the task's Host binary and shared package first, reusing the existing
development toolchain. Set `PI_DESKTOP_HOST_BIN` if the binary is outside the
worktree. The default command uses only local S3 and temporary Host profiles.
With explicit authorization, run:

```bash
node scripts/e2e-config-sync-multidevice.mjs --live-s3 --env-file /authorized/path/.env
```

Live administration needs an existing Python 3 + boto3 environment. The file
must provide `S3_HOST`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`,
`S3_SECRET_KEY`, `S3_DOMAIN_MODE` (`false` = path-style), and optionally
`S3_SESSION_TOKEN`. Credentials stay in memory/stdin, never arguments or logs.
The harness creates its own UUID prefix under `pi-desktop-tests/`, checks
initial emptiness, then runs the same actual Host journey. It needs scoped
list/get/put/delete and bucket-versioning read permission; versioned buckets
also need version listing/deletion. It stops every Host before deleting only
the exact test-prefix inventory, including versions/delete markers, and checks
final emptiness. Failed preflight never grants cleanup ownership. No production
Desktop profile, model call or executable capability is used. Output records
the candidate/base and Host binary hash; uncommitted task changes are explicit.

## Continuous integration

`.github/workflows/ci.yml` runs two jobs on pushes to `main`, on pull requests,
and on manual dispatch, skipping both when a change touches only `docs/**` or
`**/*.md`:

- **JS build / typecheck / lint / test** — `pnpm install --frozen-lockfile`,
  `pnpm build:js`, `pnpm --filter @pi-desktop/desktop typecheck`, `pnpm lint`,
  `pnpm -r --if-present test`
- **Rust host-core test** — `cargo test -p host-core --locked`

`.github/workflows/docs-check.yml` covers the paths `ci.yml` ignores: it runs
`pnpm docs:check` (the docs locale pair check) when `docs/**`, the READMEs, the
shared changelog sources, or the check scripts change. `check:release-docs` is
deliberately not in CI because release branches must pass it with the stable
version explicitly supplied for a prerelease preview.

`.github/workflows/release.yml` builds on a `v*.*.*` tag. A `verify` job first
repeats the `ci.yml` checks (a tag push does not trigger `ci.yml`), and the
build matrix waits for it. Each platform runner then
validates the tag against `apps/desktop/package.json` before packaging, then
runs the native `dist:mac`, `dist:win`, or `dist:linux` command. The Linux
job uses Ubuntu 22.04 so host-core stays on glibc 2.35, then
`scripts/check-linux-host-glibc.mjs` refuses a binary that needs a newer
glibc. Each Linux runner (native x64 and arm64) also exports the exact
app.asar from its own unpacked tree as a versioned release asset; the macOS
matrix covers arm64 and Intel x64 and
the publish job assembles the GitHub Release. Tag builds Developer ID-sign,
notarize, and staple macOS artifacts; `workflow_dispatch` may set
`sign_macos: false` only for unsigned debug artifacts. See the [release
runbook](../docs/spec/06-delivery/06-release-runbook.md).

### Provider certificate regression

- `node scripts/e2e-provider-certificates.mjs`: real desktop launcher and
  bundled sidecar against a loopback TLS model; tests trust, terminal failure,
  inherited extra CA, and hostname validation. Requires installed Electron.
- `node scripts/e2e-provider-certificate-ui.mjs`: production transcript error
  component, localized guidance and detail disclosure. Requires built desktop
  styles. Optional `PI_CERTIFICATE_EVIDENCE_DIR` saves a review screenshot;
  `--baseline` renders the `origin/main` error component for comparison.
