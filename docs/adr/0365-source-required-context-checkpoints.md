# ADR 0365: Source-required context checkpoints — no source-less append, no source-less service

- Status: Accepted
- Date: 2026-12-29
- Deciders: PI-Desktop core
- Related: ADR 0030, ADR 0064, ADR 0344, ADR 0347 (compatibility clauses
  superseded below; the ADR 0347 record itself is unchanged),
  `03-runtime/02-agent-runtime.md` §5.1 / §5.1a / §5.1b,
  `03-runtime/04-data-storage.md` §2.1,
  `03-runtime/06-host-rpc-protocol.md` §Sessions,
  E2E-COMPACTION-proven-checkpoint-write,
  E2E-COMPACTION-checkpoint-source

## Context

ADR 0347 made checkpoints proven: the Host owns the compaction source, a
source-bearing append is conditional on the covered prefix still hashing
to the captured digest, and a stale proven record is omitted at read. Its
compatibility clauses kept the pre-contract world readable and writable:
a record with no `source` stayed valid under the anchor-existence rule,
the Host still accepted source-less appends from legacy producers, and
the current runtime filed source-less by construction on the paths whose
boundary was not the capture's tail — anchored rebuilds and undo kept
"the prior source-less filing at the live boundary" (`02-agent-runtime`
§5.1), and an idle rebuild could use a live-fallback equivalence in place
of a durable capture.

That compromise has a concrete failure mode, already exercised by the
transcript-delete coverage: a source-less checkpoint's anchors name
surviving rows only, so anchor resolution cannot see the covered payload
a delete just removed, and retirement has to be guessed from coverage
rather than proven from a capture-time certificate. More generally, two
classes of checkpoint — proven and anchor-only — with two validity rules
means every reader (active context, divider, restore, handoff summary)
must re-decide which class it is holding.

The user has now approved closing that gap: a checkpoint may be created
only against a source captured from the durable line, and only a
validated checkpoint may be served. Pre-contract source-less lines are
the compatibility cost to manage, not a behaviour to preserve.

## Decision

1. **Every new append carries its capture-time source.**
   `session.appendCompaction` without a `source` is refused with
   1008 / `CONFLICT` and writes nothing, whoever the producer is. A
   `source` whose shape does not decode stays `INVALID_PARAMS` (1002);
   a decoded source that no longer matches the durable line stays one of
   the `CONFLICT` refusals ADR 0347 defined. The Host never invents a
   source for a record that arrives without one.

2. **Only the validated chain is served.** A checkpoint is served — as
   active model context, a drawn divider, restored context, a
   `getCompactionSource` chain member, or a `getHandoffSummary` member —
   only while it validates: it carries a `source`, its recomputed prefix
   digest still matches (live slice or the raw overlay derivation, as
   ADR 0347), its `baseCheckpointId` still names the last validated
   record, and its anchors remain structurally valid. A filed source-less
   record is **isolated**: it is never served in any of those roles. A
   record based on an isolated (or otherwise invalid) record is isolated
   with it — chain validation drops the dependent suffix, because the
   base no longer names the last validated record.

3. **Isolation is not erasure.** Opening a session or upgrading never
   rewrites, migrates, or deletes a pre-existing source-less line, and
   no migration mints a retroactive proof for it: nothing recorded the
   content the old summary covered. The raw messages remain fully
   served and usable; only the old summary is unreachable. An isolated
   summary cannot be restored as model context and cannot be re-proven
   after the fact. The way forward from isolated history is a new
   checkpoint derived from the current durable history; a rebuild whose
   installed view would exceed its budget may be refused, installing
   nothing, with the raw history untouched.

4. **The runtime files only from a trusted persistent snapshot.** Every
   filing boundary — handoff-summary install, manual and queued rebuild,
   idle anchored rebuild, and undo — is phrased against a
   `session.getCompactionSource` snapshot: the tail `source` for a tail
   boundary, `anchorSource` (decision 5) for an anchored boundary. There
   is no live-entry-view filing, no live-fallback equivalence substitute,
   and no source-less fallback on the idle or undo paths. When the
   needed source is unavailable — a null tail source, a boundary absent
   from the snapshot, or a Host that predates `anchorSource` — the
   operation fails or is refused, installs nothing, and leaves the
   previously validated checkpoint untouched.

5. **`session.getCompactionSource` gains an optional `throughMessageId`.**
   Omitted, the read is unchanged: `{ messages, compactions, source }`
   for the tail, with `compactions` now the validated chain only.
   Present, the same single snapshot (same `messages`, `compactions`,
   and tail `source`, read at one base) additionally carries
   `anchorSource: CompactionSource | null`: the source computed in that
   snapshot at the requested boundary — `throughMessageId` equal to the
   requested boundary, `prefixDigest` over the snapshot's parent-slice
   logical prefix through it, and `baseCheckpointId` the tail `source`'s
   base verbatim (the same snapshot's base, never an anchor-local
   re-resolution: an anchor before the tail checkpoint's boundary still
   carries the tail base, null only when the snapshot's tail base is
   null). `anchorSource` is null when the snapshot holds no usable
   capture at that boundary — an unknown, child-row, or empty-string
   anchor; a non-string `throughMessageId` parameter is `INVALID_PARAMS`
   (1002) and never downgrades to the tail shape. A checkpoint filed at that boundary carries
   `anchorSource` under the same rule as a tail filing (the record's
   `throughMessageId` must equal the source boundary).

6. **Host and Runtime upgrade as a set.** The pairing is required in both
   directions: a new Host refuses source-less appends from an older
   runtime (its anchored/undo filings fail rather than file unproven),
   and a new runtime refuses to file against an older Host that cannot
   serve `anchorSource` (it fails the operation rather than fall back).
   Neither side degrades to the ADR 0347 anchor rule. The pairing signal
   is the `compactionProvenance` opt-in/echo on the sidecar's unbounded
   cold-start `session.get`: the sidecar opts in with the literal
   `compactionProvenance: true` on the runtime-projection shape only
   (any other value, or any other read shape, is simply not opted in),
   and the Host echoes the literal `compactionProvenance: true` only
   when that same read actually served a non-empty validated chain —
   never beside an empty, legacy, or quarantined chain, and never on a
   non-runtime-projection shape. The runtime re-checks the chain shape
   regardless (the echo never authenticates by itself); a non-empty chain
   without the echo refuses the boot, an empty chain needs none. This
   record claims no protocol-version number.

7. **Everything else in ADR 0347 stands.** Host-owned capture, the
   digest schemes and tags (`sha256:` mixed legacy, `sha256-main-v1:`
   main-only), the raw-overlay derivation, conditional-append
   verification under the state lock, the drop-on-fork rule for proven
   records that cannot be re-proven on a remapped prefix, and the
   persisted formats are unchanged. Source-less lines remain decodable
   transcript records; only new appends and service change. There is no
   SQLite schema change and no record-format version bump.

## Compatibility clauses superseded

ADR 0347 remains the record of the proven-checkpoint design and is not
edited. Its following clauses are superseded by this record:

- Decision 4, in part: a source-less record is no longer "read back by
  its `throughMessageId` alone" into service; it is isolated
  (decision 2 above).
- Decision 5: the Host no longer accepts a source-less append from a
  legacy producer (decision 1 above).
- Decision 6 (no record schema version or migration follows, because the
  source is an additive optional object): `source` remains additive on
  the record format, but it is no longer optional on a new append.
- The Consequences bullets that pre-existing checkpoints "remain
  readable and restorable by anchor" and that an older Host "still
  accepts an unproven append from a legacy producer", and the
  fork consequence that anchor-only legacy records "keep their existing
  copy/remap behavior" as a serving rule: isolated records never serve,
  in a session or in a fork child, whatever lines a fork physically
  copies.

## Consequences

- One validity rule everywhere: a served checkpoint always carries a
  capture-time proof against the durable line it claims to cover.
  Readers, dividers, restore, and the handoff summary read stop
  re-deciding record class.
- A session whose only checkpoints are pre-contract source-less starts,
  after upgrade, with no active checkpoint: the first turn runs on the
  raw (or newly rebuilt) history, not on the old summary. That is the
  visible compatibility break, stated rather than hidden. The raw
  transcript is untouched and fully browsable.
- Anchored rebuild and undo — previously source-less by construction —
  now file proven checkpoints via `anchorSource`, or refuse without
  installing. The transcript-delete scenario whose seed relied on an
  anchored rebuild filing source-less must be reworked (see
  E2E-COMPACTION-checkpoint-source).
- A mixed Host/Runtime pair cannot file checkpoints on the affected
  paths; upgrade is a set (decision 6). Existing durable data needs no
  migration either way.
- Host and runtime tests need to cover: source-less append refusal at
  the Host, validated-chain-only service with dependent-suffix
  isolation, non-erasure of isolated lines across open/upgrade,
  `anchorSource` at tail/anchored/absent boundaries from one snapshot
  base, and refuse-don't-file behaviour for idle anchored rebuild and
  undo. The cross-process acceptance journeys are
  E2E-COMPACTION-checkpoint-source and
  E2E-COMPACTION-proven-checkpoint-write.

## Alternatives

### Mint retroactive proofs for pre-existing records at upgrade

Rejected. A proof computed after the fact certifies only that today's
bytes hash to today's digest; it cannot certify that the bytes the old
summary was generated from are the bytes still on disk — the exact
guarantee a `source` exists to give.

### Erase source-less lines on open or upgrade

Rejected. Filed transcript lines are user history; silently rewriting
them on upgrade destroys the record of what was filed and breaks the
raw-history guarantee (decision 3). Isolation without erasure keeps the
history and removes only the unverifiable claim on model context.

### Keep the ADR 0347 anchor rule for source-less records

Rejected (the superseded position). Anchor existence cannot detect a
covered-payload change under surviving anchors, which is the failure
this record closes.
