# ADR 0347: Proven context checkpoints from a Host-owned compaction source

- Status: Accepted for implementation
- Date: 2026-12-06
- Deciders: PI-Desktop core
- Related: ADR 0030, ADR 0049, ADR 0061, ADR 0064, ADR 0282, ADR 0302,
  ADR 0335, `03-runtime/02-agent-runtime.md` §5.1,
  `03-runtime/04-data-storage.md` §2.1,
  `03-runtime/06-host-rpc-protocol.md` §Sessions,
  E2E-COMPACTION-proven-checkpoint-write

## Context

A model-context checkpoint is a summary plus a boundary: the durable
`throughMessageId` names the last logical message the summary covers. The
runtime builds the checkpoint from its live entry view, then appends it through
`session.appendCompaction`, which accepts a record whenever its boundary id
exists. A restart restores the newest accepted record as the active model
context.

Three facts break that assumption:

- The live entry id is not always the persisted logical id. The Host rewrites
  a provider `toolCallId` that collides across sessions before writing the
  durable row, and imported or native-pi rows mint their own ids. A boundary
  taken from the live view can therefore name an id that the transcript
  never stores, or that belongs to a different row after reload.
- A persisted message can change content under a stable id. A provisional
  streaming assistant row settles in place, and same-id updates rewrite a
  payload without changing the id or its position.
- The append is unconditional. A checkpoint is accepted even when the logical
  prefix it claims to cover was rewritten or mutated between the read and
  the append.

A read-only probe against the current write seams confirms the shape: appending
a new message after the boundary leaves the logical prefix through that
boundary directly equal, while settling a provisional row in place under the
same id changes exactly that prefix. The current append accepts both, so no
layer can tell "the summarized content is still the content on disk" from
"the id survived but its payload did not".

Consequences on disk are silent: the transcript is never corrupted, but a
restart can restore a summary of content the user can no longer see, or
ignore a checkpoint whose live anchor never matched a durable row. The
transcript stays authoritative, so the failure is a wrong model context,
not lost data.

## Decision

1. The Host owns the compaction source. A new read
   `session.getCompactionSource` returns the persisted logical transcript
   (deduplicated keep-last, in transcript order), every still-valid checkpoint
   oldest first, and an opaque `source`: the durable boundary
   `throughMessageId` the snapshot ends on, the Host digest of the logical
   message prefix through that boundary (`prefixDigest`), and the checkpoint
   in force there when the line was read (`baseCheckpointId`, null when none).
   `source` is null when the session holds no durable row; a runtime refuses
   rather than inventing a boundary.
2. The runtime reads that snapshot before it awaits the summary request and
   derives the checkpoint from the captured logical messages and checkpoint
   chain. It sends the same `source` back with `session.appendCompaction`, and
   the record's boundary is the source's boundary, never a live entry id.
3. The Host writes conditionally when the checkpoint carries a `source`.
   Under the same state lock that orders message appends and transcript
   rewrites, it recomputes the logical prefix digest through the boundary and
   compares it with `prefixDigest`. It appends when the covered prefix still
   matches — new messages after the boundary are allowed (a tail append). It
   refuses with 1008 / `CONFLICT` and writes nothing when a covered message
   changed, the boundary is gone, or the checkpoint in force there is not
   `baseCheckpointId`.
4. The checkpoint line carries the `source` as an additive optional object.
   When the Host serves the chain, a proven record is valid only while its
   recomputed prefix digest still matches; a stale proven record is omitted
   instead of becoming the active checkpoint, a drawn divider, or restored
   context.
5. A record with no `source` is not proven. One persisted before this contract,
   or appended by another producer, stays readable under the existing
   anchor-existence rule. The Host still accepts such an append from a legacy
   producer, but this runtime never creates one: when the read is unavailable or
   returns a null `source` it fails the compaction instead of appending without
   a source. The Host does not invent a source for an unproven record, because
   nothing recorded the content it covered.
6. No visible message is rewritten, no transcript or UI field changes shape,
   and no SQLite schema, storage file, process model, or ownership boundary
   changes. `source` is an additive checkpoint-line object, so no record
   schema version or migration follows.

## Consequences

- A restored checkpoint now matches the content it summarized, including after
  an in-place streaming-row settlement or a cross-session tool-call id rewrite.
  The anchor is the Host's durable logical boundary.
- A checkpoint append costs one Host-side digest over the logical prefix
  through its boundary. It is bounded by the logical transcript, not by the
  display projection or the current window.
- A rewrite that preserves the same logical messages and ids keeps a proven
  record valid; a rewrite that produces a different prefix makes it stale by
  design. A fork remaps every surviving id onto a prefix that exists only in
  the source session, so a proven checkpoint cannot be carried across it and
  cannot be re-proven without minting a proof for history the summary never
  saw. The fork therefore drops the proven checkpoint and every proven record
  based on it from the child transcript; the limitation is drop-on-fork, not a
  re-derived proof. Anchor-only legacy records keep their existing copy/remap
  behavior.
- A refused write leaves the previous checkpoint authoritative. There is no
  partial, memory-only, or locally installed record on failure.
- Preexisting checkpoints cannot be verified. They remain readable and
  restorable by anchor; the limitation is stated rather than repaired by
  guessing.
- A runtime facing a Host that does not serve `session.getCompactionSource`,
  or a session whose snapshot carries a null `source`, fails the compaction
  instead of appending without a source. No source-less record can come from
  this runtime, so the guarantee covers every checkpoint it writes; an older
  Host still accepts an unproven append from a legacy producer.
- Host tests need to cover tail append, covered-prefix mutation, checkpoint in
  force mismatch, stale-at-restore, and the unproven legacy read. The
  cross-process and transcript-window journeys are recorded in
  E2E-COMPACTION-proven-checkpoint-write.

## Alternatives

### Verify only the boundary id, as today

Rejected. The id survives a same-id payload update, which is exactly the
failure that makes a restart restore a summary of content the transcript no
longer holds.

### Have the runtime compute and verify the digest itself

Rejected. The digest is a property of the Host's persisted logical
representation; computing it in the runtime would duplicate the storage
authority across the process boundary and break whenever the Host changes
how it deduplicates or orders rows.

### Bump a record schema and migrate checkpoints

Rejected. The source is optional and additive; an absent source already means
"unproven". A schema version or migration would rewrite user data for no
additional guarantee.

### Ignore every checkpoint that lacks a source

Rejected. That would discard valid pre-contract compaction history and
silently change model context on upgrade. The contract keeps those records
readable under the existing anchor rule and states that they cannot be
verified.
