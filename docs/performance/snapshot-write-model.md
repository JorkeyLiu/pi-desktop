# Snapshot sidecar write model

Status: research note only — not an ADR, not an accepted format contract, and no format change is
proposed for implementation now. Verified against the heavy-session worktree at `f7cf64c18` and the
`jorkey/integration` reader/writer at `113950dbf`. Anchors are to those trees (`snapshots.rs` =
`crates/host-core/src/transcripts/snapshots.rs`).

## Current V1 invariants

- One append-only JSONL sidecar per session, `sessions/<sessionId>.snapshots.jsonl`
  (`snapshots.rs:401` heavy, `:75` integration). Each line is `{"type":"snapshot",...}` from
  `tagged()` (`crates/host-core/src/transcripts.rs:599`) wrapping
  `SnapshotLine{schema:1, sessionId, savedAt, callId, delegationId, message}` (`snapshots.rs:111`
  heavy, `:37` integration; `SNAPSHOT_SCHEMA` at `:68`/`:35`).
- Every accepted line carries the **whole** `MessageRecord` — id, role, toolName, isError, blocks,
  meta, createdAt, announceOrder, contextAnchor (`transcripts.rs:49`). `accept()` clones the
  existing record, overwrites only the tool_call block's `result` and `text`, inherits
  announce/context coordinates only when absent, and skips the append when unchanged
  (`snapshots.rs:1348`, `:1364`, `:1370` heavy; `:473`, `:489`, `:495` integration).
- Readers apply the newest complete schema-1 own-session line per `(callId, delegationId)`, only
  onto a base row still `running` (`snapshots.rs:637`, `:935` heavy; `:197`, `:227` integration).
  A torn tail is never an overlay.
- Rewrites are safe by ordering: `plan_rewrite` folds accepted overlays into the transcript rows
  being written; pruning runs only after that file is durable (`transcripts.rs:1418`, `:1446`,
  `:1455` heavy). A row matching neither launch nor snapshot is an explicit edit and retires its
  overlay; keys absent from the rewrite, or with no launch row to judge against, are retained
  (`snapshots.rs:1013`, `:1040` heavy; `:305`, `:332` integration). `update_message` calls
  `forget()` for the same reason (`transcripts.rs:1528`).
- Lines a build cannot interpret are skipped by readers and preserved only within each path's
  limits (see [snapshot-format-transition.md](snapshot-format-transition.md) §2): only
  valid-UTF-8, non-empty complete lines are classified at all (foreign session, newer schema,
  malformed, fenced). Heavy fold copies every non-recorded byte verbatim — empty and
  invalid-UTF-8 lines included, never re-parsed (`snapshots.rs:842`); heavy rewrite/prune copies
  valid-UTF-8 unaccepted lines and invalid-UTF-8 bytes verbatim (`:1216`) but drops empty
  complete lines and an excluded-key parseable tail (`:1108`). Integration is String-only:
  one invalid-UTF-8 line fails its whole read (`read_line`, `:184` there) and its whole-file
  rewrite (`read_to_string`, `:355` there); valid-UTF-8 unknown lines are retained
  (`trim_end`-ed) and empty lines are skipped (`:369` there); and its rewrite treats an
  unterminated tail as a final `lines()` segment, re-emitting retained lines with a terminating
  newline — so "verbatim" does not hold at the tail there.
- The heavy tree adds no format change, only write discipline: a shared persistent sidecar lock
  (`snapshots.rs:729`), a fold dropping exactly the recorded superseded ranges once obsolete bytes
  clear 8 MiB and half of live bytes within a 32 MiB scan ceiling (`:75`, `:82`, `:814`, `:871`),
  and a torn-tail fence so an append cannot promote an unterminated tail (`:1433`, `:1462`). The
  integration baseline has none of these: whole-file `rewrite_sidecar`, no lock (`snapshots.rs:349`).

## Where bytes repeat (structural; not measured for this note)

Each progress append re-emits the full record: unchanged `args`, envelope ids, `meta`, and the
result twice — structured in `result`, and escaped as block `text`, because the JS producer sets
`content: JSON.stringify(result)` (`packages/agent-runtime/src/delegation-message.ts:14`, `:64`).
The ignored synthetic fixture in `crates/host-core/src/sessions/snapshot_bytes_perf_tests.rs:1`
attributes exactly these on-disk buckets, but it is test-only, synthetic, was not run for this note,
and its numbers are not real-world savings.

## Alternatives for reducing bytes

1. **Format-neutral fold tuning** (lower/adapt thresholds, or fold on settlement). Keeps V1
   readable everywhere; cuts retained bytes after a fold, not append volume; pays rewrite
   amplification under lock.
2. **Reference unchanged `args`** on later lines of the same `(callId, delegationId)` — the
   test-only what-if at `snapshot_bytes_perf_tests.rs:45`. Needs a new line shape and escaping for
   a literal value equal to the marker.
3. **Derivable-`text` omission** when `text` reproduces the final `result` byte-for-byte
   (`snapshot_bytes_perf_tests.rs:51`). Safe only under the verbatim rule below.
4. **Delta/patch progress lines (V2)** with a full V1 settlement line. Smallest progress appends;
   carries the compatibility risks below.
5. **Split line kinds**: progress as a new unknown-to-old-readers type, settlement still V1. Old
   builds skip progress and keep the settlement.
6. **Compression/binary sidecar.** Largest theoretical saving; rejected for now — it breaks the
   human-readable JSONL model and partial reads.

## Risks that rule out a silent format change

- **V1 whole-record replacement.** `overlay()` assigns `*record = snapshot.clone()`
  (`snapshots.rs:940` heavy, `:232` integration). A delta in a V1-shaped line would lose every
  omitted field (`args`, `meta`, coordinates) or fail to parse — deltas must never masquerade as V1.
- **V2 progress + V1 settlement under an old app.** Old readers skip unknown lines and still apply
  the V1 settlement (`transcripts.rs:1265`, `:1289` integration) — until the old app acts. Its
  `forget()`/prune removes only lines it interprets while unknown lines are preserved verbatim
  (`snapshots.rs:1292`, `:1051` heavy), so surviving V2 progress can resurrect over an explicit edit
  when a new build reopens the file. Checkpoint monotonicity (`keep_stored`, `snapshots.rs:1338`
  heavy) runs only inside the new writer's merge, so an old-app edit can regress the handoff
  checkpoint generation. Old `append_line` terminates a torn tail with a bare newline
  (`transcripts.rs:921` integration) rather than the heavy fence, and a main-transcript rewrite
  emits only message/compaction lines (`transcripts.rs:1427` heavy), so tail and compaction
  behavior diverges between sidecar and transcript under downgrade.
- **References must not dangle.** A ref breaks when the fold drops its superseded source line
  (`snapshots.rs:871` heavy), when a truncated branch/revision switch removes the launch row
  (`snapshots.rs:1013` heavy), or across restart/eviction. A ref needs an explicit durable source
  identity, and fold/rewrite must materialize or retain the source — "the previous line" is not
  an identity.
- **`text` is verbatim, not derivable by default.** JS `JSON.stringify` keeps insertion order
  (`delegation-message.ts:14`); Rust `serde_json` in this build has no `preserve_order`, so its
  serialization is sorted-key and can differ byte-for-byte from the JS raw text
  (`snapshot_bytes_perf_tests.rs:17`). Also, `accept()` takes `text` from the incoming record while
  separately rewriting `result`, including the `keep_stored` checkpoint swap (`snapshots.rs:1364`
  heavy), so `text` may intentionally diverge from the final `result`. Semantic equality is not
  enough; only a byte-exact reproduction of the stored raw `text` may be elided.

## Recommendation

Keep V1; change no format now. If a byte problem is later proven on realistic captures, sequence any
new shape as: (1) a **reader-first compatibility phase** — new readers accept both shapes, writers
still emit only V1; then (2) an **explicit migration boundary** for writers, with a **rollback
export** that materializes refs/deltas into full V1 records old builds can read, verified before
any old build opens the file. The full transition design — phased enablement gates, explicit
no-write conditions while an older binary cannot be constrained, rollback-export rules, and an
executable acceptance matrix — is in [snapshot-format-transition.md](snapshot-format-transition.md)
(proposal under review; it decides no encoding and approves no format change). Never silently emit a shape an older field build will rewrite,
forget, or fold.

## Falsifiable upgrade/downgrade test matrix

| # | Sequence | Expected | Fails if |
|---|---|---|---|
| 1 | V1 only: progress ×n → settlement → rewrite/fold → reopen | Effective records equal the pre-change baseline; settled report survives sidecar pruning | Any field differs, or settlement lost on prune |
| 2 | New reader + old (integration) writer files incl. edit/`forget` | New reader equals old reader effective records | New reader applies/drops/resurrects any overlay differently |
| 3 | New writer (V2 progress + V1 settlement) → new reader | Equals row 1 baseline | Progress or settlement differs by any field |
| 4 | Row 3 → **old app** edits the Task row, rewrites/compacts → new reader reopens (**no rollback export first**) | *Documented hazard, not a pass expectation* (unified with snapshot-format-transition.md A5): the old app's String rewrite preserves unknown new-shape lines verbatim, so resurrected progress overwriting the explicit edit and/or checkpoint regression on reopen is the **expected** outcome. This row demonstrates the downgrade window; "explicit edit wins, generation ≥ maximum" is expected only after rollback export (row 5 / transition A6) | Row treated as "edit must win" without export, or resurrection/regression observed after a verified rollback export |
| 5 | Row 3 → rollback export → old app reads | Full settled record incl. checkpoint; zero refs/deltas remain | Old app shows launch-only or partial record |
| 6 | Refs/deltas + fold dropping the source; branch truncation without launch; restart mid-sequence; torn tail at each boundary | No dangling ref: materialized/retained source or loud error, never a wrong record | A record silently resolves to a missing/wrong source |
| 7 | `text` battery: JS-order text, `keep_stored`-diverged text, semantically-equal reordered/escaped text | Stored `text` byte-identical to the producer's raw text in all cases | Any case normalizes/reorders/regenerates `text` |
| 8 | Marker collision: literal args/text equal to a ref marker; missing/null/changed args | Literals round-trip; changed/missing args fall back to full emission | A literal marker value is mistaken for a reference |

## Decision gates before any writer change

- Byte-saving thresholds are recorded **before** the experiment runs, on realistic captured sidecars; synthetic fixture output alone cannot pass a gate.
- Rows 2, 3, and 5 pass on the exact builds that would ship and downgrade in the field; row 4's hazard outcome is demonstrated and recorded (transition §4/D2) — row 4 passing as an edit-wins expectation without export would contradict the old build's verbatim-preservation semantics.
- The migration boundary (when writers switch, what triggers rollback export) is a recorded decision, not an emergent property of a release.
- No gate here was run; this note asserts code facts and required evidence only, and claims no measurements.
