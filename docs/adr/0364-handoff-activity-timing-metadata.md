# ADR 0364: Persist optional handoff activity timing on installed checkpoints

- Status: Accepted — runtime contract ready; renderer consumption and
  E2E re-verification follow against the final built change. Amends
  ADR 0360 (handoff observability) only by admitting the optional
  durable timing fields below; every trigger, safeguard, install shape,
  and live-frame contract in ADR 0357/0360 stands.
- Date: 2026-12-28
- Deciders: PI-Desktop core
- Related: ADR 0333 (durable installed delegate handoff checkpoint),
  ADR 0357 (runtime-owned handoff), ADR 0360 (handoff observability —
  live `handoff_activity` event and per-checkpoint summary read)

## Context

ADR 0360 made a running handoff observable live (one transient
`handoff_activity` stream per operation) and made an installed
checkpoint's summary readable. The live stream is transient by design:
after install, restart, or panel reopen, nothing durable recorded how
long the summary operation took, how many raw attempts it used, or
which frozen trigger snapshot (resolved threshold, estimated occupancy,
latest measured usage) fired it. A reopened historical handoff row
could therefore show the summary text but no timing provenance, and a
delegate row could not be distinguished from a long-running attempt by
durable evidence alone.

## Decision

**One optional durable timing record on installed checkpoints.**
Both owners persist the same optional shape,
`DelegationHandoffActivityTiming`, when — and only when — a summary
operation actually ran and installed:

- `MainHandoffCheckpointDetails.handoffActivity?` (main owner) and
  `ContextCompactionMark.mainHandoff.handoffActivity` (the mark that
  carries the identity-only main record);
- the existing `DelegationHandoffCheckpoint.handoffActivity` (delegate
  owner) now preserves the same timing durably.

Required fields: `startedAt`, `endedAt`, `attempts`, `maxAttempts`.
Optional fields, each independently omittable: `thresholdTokens`
(the actual resolved token threshold that fired the attempt),
`estimatedContextTokens` (the occupancy estimate the trigger decision
used), and `latestMeasuredContextTokens` (the raw latest real provider
usage participating in that estimate, when one exists). No other
fields are invented: there are no synthetic before/after token figures;
any before/after readout the UI shows comes from the existing actual
main marks and delegate `contextTokens` records.

Live frames carry the same frozen optional trigger-evidence snapshot
(`thresholdTokens` / `estimatedContextTokens` /
`latestMeasuredContextTokens`, via `triggerEvidence`) for both owners
when that evidence is actually known; delegate live frames gained the
same frozen evidence as main/durable in the follow-up alignment. The
durable record preserves the settled timing (`startedAt`/`endedAt`/
`attempts`/`maxAttempts` plus the same optional snapshot), frozen once
the operation settles. Live elapsed stays a derived clock readout
(`now - startedAt`), never a stored snapshot field.

## Alternatives considered

- **No durable timing (status quo ante):** rejected — reopened and
  restarted history rows cannot show attempt provenance, and the
  resumed-chain panel cannot be asserted against durable evidence.
- **Required timing fields on every checkpoint:** rejected —
  boundaries that install without a summary operation (manual rebuilds,
  legacy installs) have no operation to time; making the fields
  required would force fabricated zeros or a migration.
- **Invented before/after token fields:** rejected — the frozen
  trigger snapshot already records the actual threshold and estimate;
  synthesized deltas would be a second, reconcilable-looking truth.
  Consumers must not sum or reconcile the three snapshot numbers.
- **A separate timing side-store:** rejected — timing that is not on
  the checkpoint record drifts from the install it describes and needs
  its own migration and garbage collection.

## Compatibility and migration

- **Optional and additive:** every new field is optional at the
  contract level. Legacy checkpoint records with no `handoffActivity`
  remain valid and render without timing provenance. No data
  migration is required or performed.
- **Independent salvage:** `sanitizeDelegationHandoffActivityTiming`
  validates and salvages the timing record independently of the
  checkpoint. A corrupt or partially-corrupt timing record (including
  a corrupt optional numeric field) drops only the offending field —
  or the whole timing record when a required field is unusable — and
  never invalidates the checkpoint, its summary, or its retained tail.
- **Older consumers** ignore the unknown fields; **newer consumers**
  treat absent timing as "not recorded", never as zero elapsed or
  zero attempts.
- **Additive live-stream change:** delegate frames now carry the same
  optional frozen trigger evidence when actually available; old
  consumers remain compatible because the fields are optional.

## Rendering amendment (expanded handoff history)

The durable timing record above is unchanged, but expanded historical
handoff rows (main and delegate) no longer render it — or any other
diagnostic figure (duration, sends used, context usage, savings, or
trigger snapshot) — even when a record fully populates those fields.
The expanded body is only the section head naming the summary
("Handoff summary") with its whole-text copy control over the
rendered summary, exactly as the legacy delegate body has always
drawn. Timing and snapshot figures remain visible only while an
attempt is live, in the transient `handoff_activity` node (ADR 0360);
they are not permanent transcript chrome. No persisted field, contract,
or manual-rebuild behavior changes with this rendering decision.

## Consequences

- Reopened/restarted historical handoff rows (main and delegate,
  including a T1 anchor inside a resumed chain) carry the frozen
  attempt timing and trigger snapshot durably, but their expanded
  bodies state none of those figures (see the rendering amendment
  above); the live activity node is the only surface that states them.
- E2E asserts timing provenance from the durable records (not the
  expanded rows); a missing optional field is an absence of
  evidence to report, not a license to fabricate values in the
  harness.
- **Result rendering (both owners, shared shape):** a `completed`
  attempt never renders as a footer — its durable checkpoint row
  (shared handoff title/generation) is the permanent trace. A `failed`/`cancelled` terminal renders as a temporary
  activity result for `HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS` (10s from
  its `endedAt`), visible once per operation, surviving the end of its
  own turn, then expiring (expiry proof owned by the mounted UI test;
  E2E asserts the accurate once-visible result at the immediate gate,
  not a long TTL wait). Closed-run freshness state prevents a stale
  success (or terminal) from one run leaking into a later run — e.g.
  no old success row may render after a resumed chain's final report.
  No pagination behavior changes follow from this record.
- If a future change makes any timing field required, that is a new
  contract event needing its own migration/compatibility decision.
