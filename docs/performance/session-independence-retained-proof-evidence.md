# Retained-proof scoped-delete evidence (`fae6f245a` → `6ea0439e7`)

This document records the measured evidence behind the aggregate retained
proof for ordinary explicit scoped `turn`/`after` splices (normative
contract: `docs/spec/03-runtime/04-data-storage.md` §2.1/§5; decision:
`docs/adr/session-storage-delegated-histories.md`, retained-proof
supplement). It is an evidence record, not a contract: numbers below are
measurements from one machine and one synthetic fixture, and the bounds
that define the proof's correctness live in the spec, not here.

## What was measured

- **Sides.** A = baseline host built at `fae6f245a` (host binary SHA-256
  `6bdf1ef51d8fb0fa7cdf1652bad87329c86f11577e3d2aa0c7c377fa2ffcb0e7`).
  B = candidate host built at `6ea0439e7` (host binary SHA-256
  `8ad48c3ae2b6f3e410e481f0ab23635ad0a2294aa495591553c4d9bda9cd19f0`),
  which folds the retained proof's digests during the strict
  verification pass instead of re-hashing at plant and commit time.
- **Same source.** Both sides ran against byte-identical copies of one
  golden transcript directory seeded once by the `fae6f245a` host through
  the legitimate producer path (import skeleton + ordered appends):
  6,016 presented rows, of which 6,000 packed child rows of 65,536 body
  bytes each; golden totals 399,198,592 bytes (packed child file
  395,552,688 bytes, owner 3,644,603 bytes, snapshot sidecar 1,301
  bytes). Per-case copies were hash-checked against the golden before
  each run and deleted afterwards.
- **Environment.** macOS (Darwin 24.6.0, arm64), Apple M1, 16 GiB RAM,
  Node v24.12.0, rustc 1.94.1. Runs executed 2026-12-28 (UTC) in an
  otherwise idle checkout; no other build or benchmark process ran
  concurrently.
- **Method (host RPC level).** One host process per case. Round 1:
  `session.deleteMessagesScoped(u-mid, turn)` — the *cold* delete, no
  proof live yet. Round 2, same process, *no* intervening
  `session.get`/`deleteMessageOptions`: `session.deleteMessagesScoped(u-anchor, turn)`
  — the *warm* delete, which may reuse the proof round 1 established.
  No read before or between rounds could seed a proof; target existence
  was proven by the golden hashes and by each delete's own `deletedIds`.
  After both rounds the host restarted and `session.get` verified the
  presented count (6,012), retained samples, and absent targets, timed
  separately. Two snapshot shapes: *small* (the golden's ~1.3 KiB
  sidecar) and *large* (per case, 92 lines injected directly into a
  copy of that sidecar). The "184 MiB" is the injection loop's target
  (`snapTargetBytes` = 192,937,984 bytes), not a line count: each
  injected line embeds its 1 MiB pad twice — as `syntheticPad` in
  the tool result and again in that result serialized as the block
  `text` — plus JSON framing, so each line is 2,098,420–2,098,428
  bytes (~2.00 MiB) on disk. The loop therefore stops after 92
  lines: 1,301-byte golden base + 193,055,296 injected bytes =
  193,056,597 bytes before the deletes, 118,613 bytes (~0.11 MiB)
  past the target because the 92nd line crosses it. The injected
  lines are direct-written, schema-1 MessageRecord-shaped records
  under synthetic-unrelated keys (`snap-unrel-*`), not producer
  `appendMessage` rows, so *large* exercises sidecar
  scan/cache/rewrite over ~184 MiB without being a producer-shaped
  184 MiB sidecar. After round 1 the sidecar records 193,055,296
  bytes (same size and hash after round 2), 1,301 bytes below the
  pre-delete size — exactly the golden base size. The retained
  logs record only that post-delete size and hash, not which base
  rows were dropped or rewritten, so this evidence identifies the
  arithmetic but makes no claim about the base rows' fate.

## Results (final eight runs, `6ea0439e7` vs `fae6f245a`)

Four interleaved runs per side (`final8-01-A … final8-08-B`), every case
`verdict=pass`, pack bytes identical before/after, restart verification
structurally identical (presented 6,012/6,012). Operation times in ms:

| Case | Round | A (baseline) raw | A median | B (candidate) raw | B median |
| --- | --- | --- | --- | --- | --- |
| small | 1 (cold) | 1624, 602, 564, 683 | 642.5 | 656, 650, 658, 658 | 657 |
| small | 2 (warm) | 553, 573, 555, 597 | 564 | 309, 312, 316, 315 | 313.5 |
| large | 1 (cold) | 2016, 2242, 2737, 1901 | 2129 | 2345, 2197, 2164, 2072 | 2180.5 |
| large | 2 (warm) | 746, 972, 796, 750 | 773 | 405, 414, 408, 422 | 411 |

Reading: the cold first delete pays the strict per-frame verification
on both sides (medians within noise of each other); the warm second
delete is where the candidate's proof reuse shows — small 564 → 313.5 ms,
large 773 → 411 ms, with tight candidate side variance on the warm
round. This claims nothing about first-delete speed.

An earlier three-pair round against the intermediate candidate build
`774266585` (host SHA-256 `28610855d674…`) showed the same shape
(cold ≈ baseline, warm ≈ 312–316 ms small / 411–418 ms large) and
motivated the final dedup in `6ea0439e7`: `774266585` had already
scoped the proof to explicit `turn`/`after` (the initial build let
revision splices reuse and plant it — corrected there, with a
regression test) and folded funnel columns as rows were written
instead of retaining a per-row columns map; `6ea0439e7` removed the
remaining duplicate work — re-hashing every retained column at plant
time and again under the write lock at commit — by folding both
digests during the single strict-verification pass and re-registering
the confirmed digests directly. Cold cost is unchanged by design: with
no proof live, every retained frame is read and strict-verified exactly
as before.

## Supporting checks

- **Repository `small` preset:** all 6 cases pass at `6ea0439e7`
  (unchanged turn/tail, each also with 15 compactions, unchanged
  revision, affected turn), with pack hashes stable on the unchanged
  cases and the revision case classified `full-repack-fallback`.
- **Delete-options menu measurement:** inconclusive. One run per side
  passed with identical byte accounting (written 3,643,886 small /
  196,699,182 large; written-by-menus 2,348,355 both sides), but menu
  times (460/9 ms A vs 438/11 ms B small; 692/9 vs 752/12 large) do not
  support a directional claim and none is made.
- **Read bytes are test-counter evidence only.** The "zero retained
  pack bytes/frames read" property is pinned by the host-level Rust
  tests in `crates/host-core/src/sessions/retained_proof_tests.rs`
  using test-only counters (`pack_bytes_read` / `pack_frames_read`);
  no production read-byte accounting exists and none is claimed here.
- **Write volume is not the saving.** The splice rewrites the owner
  file in both designs; the measured difference is retained packed
  frame reads/verification skipped on a proof hit, not bytes written.

## Electron rendered-path runs (correctness, no speed claim)

Three isolated `e2e-transcript-delete` runs (B, A, B order) at source
`a64f2184b` (Rust `6ea0439e7` hosts; JS unchanged across the range) all
PASS, including real click → menu → confirm → row-gone, dialog-cancel
preservation, revision pager `2 / 2`, and quit/relaunch persistence.
Delete-excluding-open times (ms): B1 1727, A2 1578, B3 3913. The B3 run's
raw `rowGoneWait` stage is 3599 ms (B1 1413 ms, A2 1252 ms) — an outlier
against every other stage in all three runs. (An earlier draft of this
paragraph cited 3.613 s as the row-gone wait; that figure is the derived
confirm-to-gone total, 1 ms confirmation wait + 17 ms confirm click +
3599 ms row-gone wait = 3617 ms, not a runner field.) The ordering shows
no consistent direction. These runs therefore support correctness of the
rendered path only. **No first-delete or UI-speed improvement is
claimed**; the harness polls at ~250 ms cadence, each side ran once per
ordering slot, and RSS was sampled at ~1 s intervals.

A separate two-run diagnostic at `642c1f24d` (same `6ea0439e7` host),
using a passive page-side DOM observer, bounds how much of a long
row-gone wait can be measurement lag. Run 1 (DOM-only observation):
`rowGoneWait` 2606 ms, full PASS including restart verification, with
external poll detection lagging actual DOM removal by at most 7.5 ms.
Run 2 (additionally routed through a transparent stdio shim in front of
the host): `rowGoneWait` 1356 ms, partitioned by shim timestamps into
~1349 ms of host delete round-trip, ~7 ms from response to DOM removal,
and at most 5 ms external detection lag — but the run then failed: the
post-delete canonical `session.get` timed out after 30 s (plausibly the
shim stalling on the >1 MB response frame; unproven), restart
verification never ran, and the whole run is FAIL. Run 1's complete PASS
stands; run 2's timeout may be diagnostic-shim interference and is not
evidence about the host. Neither diagnostic run carried B3's 3599 ms
wait, and run 2's partition must not be extrapolated to B3, which had
no shim — its long wait remains unattributed beyond the stage timing
itself.

## Boundaries this evidence does not change

- **Restart (superseded):** at evidence time the proof was in-process
  only and a restart returned to the cold strict path. It is now also
  persisted as a versioned sidecar holding only its source stamps and
  digests (`<session_id>.retained-proof.json`, atomically replaced): a
  post-restart hit is admitted only through the same exact-key plus
  packed-digest fence, and a missing, corrupt, wrong-schema, or
  stamp/digest-mismatched sidecar returns to the cold strict path.
  (Restart `session.get` above reads and verifies normally on both
  sides; that observation is unchanged.)
- **Body-only corruption visibility:** by accepted design, body-only
  corruption of an unrelated retained frame that preserves length,
  reference, and stamp is not detected at splice time on a proof hit;
  the row fails closed when truly read, resumed, or materialized. The
  proof is not tamper protection.
- **No schema change:** the `fae6f245a..6ea0439e7` range touches only
  host-core splice/proof code, its tests, and docs; the storage schema
  and its version gate are unchanged (schema v28).
- **Legacy strict path remains:** tail splices, legacy ids-only
  deletes, and `revision` deletes (including survivor-empty) never
  reuse or plant a proof and strict-verify exactly as before.
