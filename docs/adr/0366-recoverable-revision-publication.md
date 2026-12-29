# ADR 0366: Recoverable revision publication for `activateRevision` and `truncateFrom`

- Status: Accepted — implemented in the host-core candidate
  (additive schema-2 `operation` sibling, Decision 2; production
  entrypoint wiring, replay dispatch, and the Decision 7
  same-process gates including `list_message_revisions` and
  `session_context_state` have landed). Final host-core
  validation is recorded below; the external E2E scenario
  remains NOT RUN and no app/Electron result is claimed.
- Date: 2026-12-29
- Deciders: PI-Desktop core
- Related: ADR 0060, ADR 0120, ADR 0216, ADR 0349, D105 / D109 / D307,
  `03-runtime/04-data-storage.md` §2.1 / §4.9 / §5,
  `03-runtime/06-host-rpc-protocol.md` §Sessions,
  E2E-HISTORY-revision-publication-recovery

## Context

`session.activateRevision` and `session.truncateFrom` publish a new live
transcript file first and commit the SQLite index transaction second — the
same fixed order as every message write (`04-data-storage.md` §5) — but,
unlike an ordinary scoped `turn`/`after` delete, they publish with no
durable intent. Process death between the rename and the index commit
therefore strands the old index behind the new file: on reopen,
`session.get` serves the new branch from the file while search,
`search.context`, and `listRevisions` still serve the old branch from the
index, and nothing repairs the mix. The pre-publication side effects make
it worse: `activateRevision` re-archives the live branch and
`truncateFrom` archives the discarded tail and aborts a leftover running
turn before the publish, so an unpublished operation can still have
committed visible DB or archive effects.

A synthetic crash study (process exit after the publish seam and before
the index commit, reopened in both read orders) reproduced exactly this
mixed served state for both operations, while the journaled scoped delete
recovered coherently in both orders. That study is evidence for the
failure mode only; it claims no fix.

This change closes the window with the primitive that already exists:
the transient, bounded, self-checked publication intent, its
checked-sync barrier, its idempotent replay at `Database::open`, and its
pending/fenced entrypoint gates. No second journal, no cloned log, and
no new per-message history authority are introduced.

## Decision

1. **Both operations become intent-journaled publications.** Before the
   live transcript is published, the host durably writes one transient
   publication intent inside the session write lock, using the same
   write barrier as the scoped-delete intent: temp file `sync_all`,
   rename, and a checked directory sync where the platform supports one
   (Unix). The journal itself stays bounded (16 MiB): when a plan's
   archive payloads or turn map would exceed the inline journal form,
   they are staged first into one immutable content-addressed blob
   (`<session>.pubstage-<whole-file-sha256>.bin`), synced before the
   intent is written, and the journal carries only segment references
   (digest, offset, length — never a path). A staging failure refuses
   pre-publication with the old state fully usable and no pending mark
   taken; the exact journal bounds are rechecked before the pending
   mark, and a refusal there removes the just-staged blob. There is no
   new size refusal for histories whose archive payloads worked before
   journaling — never a silent publish without crash coverage. The
   intent is unlinked
   only after the index transaction commits durably under a scoped
   `synchronous=FULL` commit on that transaction itself, with the prior
   synchronous mode restored exactly on every exit path (including
   rollback and failed COMMIT). No global WAL checkpoint runs, and a
   plain `NORMAL` commit is not that barrier.
   For a revision switch this applies to **both** activation reseat
   branches (the verified suffix-only reseat and the full reseat):
   whichever branch the switch's index transaction takes, its commit
   is the scoped `synchronous=FULL` commit above — the intent is
   unlinked only after that commit, never after a plain commit on
   either branch.
2. **The existing journal is extended compatibly; its deletion algebra
   is not reused by stretching.** The current schema-2 payload assumes
   the post sequence is the pre sequence with a discarded subset removed.
   A revision switch or a truncate-to-prefix-plus-archive does not fit
   that algebra: the post sequence can reintroduce archived ids, share
   the pre sequence's ids and count, and differ only in which stored
   branch is live. The extension therefore records its own operation
   evidence beside — not inside — the deletion fields, and schema-2
   delete intents written by older builds must remain readable and
   The settled representation keeps schema at 2 and
   `#[serde(deny_unknown_fields)]` on the intent file, and adds one
   additive sibling, `operation: Option<PublicationPlan>` (serde
   default, skipped when `None`), beside the deletion fields. An old
   file with no `operation` loads as the unchanged delete intent
   (`None`) and replays identically; the deletion fields are left
   unused by a publication rather than stretched to fit it. The
   self-check hash domain separates the kinds (a `None` operation
   hashes distinctly from any `Some(plan)`, whose kind, chains,
   digests, turn map, archived branches, family rows, abort, roots,
   and touched root all enter the hash), so no delete proof can be
   confused with a publication proof.
   The loader must fence an unsupported sibling publication intent
   fail-closed — the same treatment the existing loader gives a
   wrong-schema intent — rather than ignoring it and serving the
   stale index; only a genuinely absent intent is `Ok(None)`.
3. **Forward if published, old if not, fail closed on ambiguity.**
   Replay classifies on recomputed evidence, not on response state:
   exact post evidence in the file and exact pre evidence in the DB
   applies forward; exact post on both sides is already-applied and
   only clears; exact pre on both sides never published and only
   clears; anything else fences the session fail-closed. Evidence must
   distinguish the target branch even when message ids, counts, and
   content metadata coincide — id-sequence digests alone do not prove
   which of two same-shaped branches was published, so the intent must
   also bind the operation's exact target (for a switch, the family root
   and the target variant; for a truncate, the cut identity) and the
   pre/post source stamps. A missing, corrupt, or mismatched target
   branch, a corrupt or session-mismatched intent, or a live transcript
   with no session row fences fail-closed; replay never guesses a
   branch, and a stale plan is never applied to drifted state.
   The plan therefore binds pre/post content chains over the **full**
   `MessageRecord` serialization — every block (text/thinking/
   tool-call/attachment/hosted-search), meta (status, usage,
   model/provider, error, revision stamps, tool-call ids,
   provenance), announce order, and context anchor, not merely the
   projected `messages` index columns, which collapse distinct
   payloads — plus pre/post id digests and **separate** pre/post
   compaction (checkpoint) chains over the full compaction records
   (a publication that drops a checkpoint anchored in the discarded
   tail is a different publication than one that keeps it). The pre
   chain is computed over the effective live records as reads
   present them (deduped, snapshot sidecar overlaid), matching the
   basis replay recomputes from the published file. The plan also
   binds an explicit known-only `turn_map` (DB rows win; payload
   turns fill gaps only; unknown stays absent), the archived
   branches in full (message JSON and turns, `Refresh` or `Mint`),
   post- and pre-publication family row plans for the touched and
   other archived families — minted row ids are minted once at plan
   time and reused verbatim by replay, so a retried forward
   completion is byte-identical — and the abort turn id, retire
   roots, and touched root. When pre/post id sequences are identical
   (same ids, different payload), the touched family's post row
   **tuples** (revision index, active flag, count, created stamp)
   are part of the DB-side proof, so ids alone cannot misread the
   pre DB side as post. The journal form is bounds-checked before
   the pending mark (Decision 1); staged branches are bounded by
   their segment digests rather than the inline count caps, so no
   archive payload gains a new history-size refusal — a plan whose
   journal form still cannot fit refuses pre-publication, never a
   silent publish. Replay verifies **all** stage evidence before
   any logical write — whole-file and per-segment digests, parsed
   records bound to their branch headers, and a well-formed turn
   map — then reseats only from the exact verified record snapshot,
   rechecked byte-for-byte inside the transaction window; a
   mutation landing between certification and apply fences.
   Missing pending evidence for a
   plan fences: there is no blind delete-style reseat path for
   publications, in-memory or on disk.
   On missing or inconclusive evidence there is **no fallback blind
   reseat** of the kind ordinary deletes take against the live file:
   without intent evidence proving the exact target, reseating would
   bake the guessed branch into the index, so the session fences
   instead (see also Alternatives).
4. **Known target turn mappings are retained exactly; unknown stays
   unknown.** Where a surviving or restored row's owning `turn_id` is
   known — from the indexed rows or the target branch's archived turn
   map — that exact link is retained on the forward path, on the
   already-applied path, and on replay; a live row's own known link is
   never overridden by archived evidence. Where the baseline leaves
   ownership unknown or partial (the archived map carries no entry,
   or the branch was archived before any link existed), it stays
   unknown exactly as the baseline would leave it: a legitimately
   incomplete mapping is not by itself ambiguity and must not be
   rejected automatically. What is forbidden is *inventing* or
   *discarding* evidence: replay must not silently reseat known
   target links to a null turn link because the mapping cannot be
   re-derived from the post-publish payload alone, and a conflicting
   known link (intent evidence vs. stored rows) fences instead of
   being overwritten. Newer appends after the crash keep their
   identity on either path.
5. **Pre-publication effects are explicit per operation and must not
   leak past an unpublished outcome.** The baseline order commits
   archive and abort effects before the publish, and they are not all
   invisible: for `activateRevision`, `archive_live_branch` refreshes
   the stamped/active variant of the live family (an append-only
   revision line plus a `message_count` update; identity and active
   flag untouched) or — when no target row exists — mints that branch
   as a new **active** variant (appended line, inserted row with
   `is_active = 1`, the family's other variants flipped inactive),
   and `archive_dropped_live_branches` does the same refresh-or-mint
   for every other family the switch drops, all before the publish;
   for `truncateFrom`, the leftover running turn is settled to
   `aborted` (`TURN_ABORTED`), the discarded tail's regenerate root
   is refreshed or minted as an inactive variant, and other dropped
   families are stored by the rewrite, all before the publish. On the
   never-published outcome none of this may be observable: no newly
   minted or flipped variant, no changed active selection or pager
   stamp, and no settled running turn whose rows are still live.
   The settled ordering removes the leak by construction rather than
   by suppression. The archive branches are planned (full payload,
   `Refresh`/`Mint`, and their turns), never written, before the
   publish; the intent binds them, target family's branch first.
   Archived branches are appended **only after the checked publish
   (the rename) has landed** — appending a refresh before the publish
   could overwrite the last-record-wins revision line the
   still-served old state reads — then the revision appends are
   checked-synced, all before the `FULL` commit. The append is
   idempotent: replay re-appends the identical payload with the
   identical identity. Archive DB changes, the deferred abort, the
   reseat, and the active flip then ride the one scoped
   `synchronous=FULL` transaction, with the synced archive files in
   place before that commit and the intent unlinked only after it.
   The stage blob, when present, rides this same lifecycle: the
   existing journal owns it (it is not a parallel/cloned log).
   Clearing the intent propagates its checked directory sync — a
   retry after `NotFound` re-syncs rather than skipping the barrier
   — and finish/replay remove the referenced stage blob only after
   that barrier has landed, so a lost unlink keeps replay possible
   with the blob still in place. Session deletion clears the intent
   first under the session write lock; if that checked clear fails,
   the journal and stage blobs are retained for recovery (the
   caller keeps its pending/fence evidence) and no blob is removed.
   Orphan blobs left by a pre-intent staging crash/sync failure or
   an interrupted post-clear removal are reclaimed later — in
   the one grouped open-time pass over all sessions (never by
   enumerating the sessions directory on a normal read, which
   pays one exact-path journal probe only) — by exact owned
   filename only (`<session>.pubstage-<64-hex>.bin`), under a
   non-blocking session try-lock the publisher itself holds across
   staging, keeping the union of the disk journal's and this
   connection's pending-evidence stage references. An unreadable
   intent, an unknown/fenced session, or lock contention preserves
   every blob for a later retry: reclaim is eventual, never a
   synchronous cleanup guarantee. Same-process exceptional
   returns (a failed checked clear, a refused publish) retry
   through the tracked journal replay, which removes only the
   exact stage blob that journal named — direct owner cleanup,
   never enumeration. Staging and loading stream in
   bounded chunks (whole-file and per-segment hashes updated as
   bytes flow; payload sizes counted without materializing them;
   claimed ranges checked against the actual file length before
   any segment is read), with no new size cap and no whole-blob
   copies; the exact segment bytes and parsed records retained
   for verified replay are the data being applied, not extra
   copies of the blob.
   Archive appends are append-once in effect: a retry whose latest
   matching revision line already carries the verified record
   writes nothing, so repeated replay — including after a DB abort
   of the replay transaction — never grows the revisions file.
   Replay to the old state therefore presents no half-switched
   revision list, active selection, or turn state, because on the
   never-published path none of these effects has been applied.
   Both operations drive this through the one common
   publish-and-commit funnel; a pre-publication failure (including
   an unresolvable switch target, planned only after the target
   payload resolves) leaves no archive or abort effect at all.
6. **Each operation keeps its own baseline guards; none is widened or
   narrowed.** `session.truncateFrom` preserves exactly its current
   guards, evaluated before any effect: unknown session or unknown
   `fromMessageId` (`NOT_FOUND`), invalid cut parameters, and the
   protected-collaboration refusal (`PERMISSION_DENIED`) when the
   **first discarded** message carries a `session_message` — only
   that first discarded row is guarded today, and this decision does
   not extend the check to later discarded rows. A leftover running
   turn is not a refusal for a truncate: it is settled by abort
   (Decision 5), so no running-turn `CONFLICT` is claimed for
   `truncateFrom`. `session.activateRevision` currently has **no**
   scoped-discard guard: it does not refuse on a protected
   `session_message` row or a running-turn-owned row in the branch it
   drops, and this decision claims none — adding one would be a
   separate behavior change, not journaling. Its baseline refusals
   (unknown revision, missing payload) stay as they are. Revision-
   variant deletion (`scope: "revision"`) is a separate operation
   with its own guards and is unchanged by this decision. Checkpoint
   preservation keeps its existing meaning for both — a checkpoint
   survives only while its boundary remains in the published sequence
   and its source validation still passes; recovery invents no
   source and re-proves nothing (ADR 0365). A refused operation
   changes nothing observable.
7. **Pending work gates its own session only, in-process and at open.**
   While an intent is pending or a session is fenced — including a
   same-process failure after the publish whose finish step fails —
   no entrypoint in the established set (history and indexed reads and
   search including legacy search and search-context, appends, further
   deletes, revision/history writes — explicitly including
   `list_message_revisions` and `session_context_state`, which this
   decision gates with the same same-process recovery check — and
   inflight recovery) serves or mutates on the stale index: each
   completes recovery for its session first or fails closed for that
   session. The gate is taken at the broad sibling surfaces, not
   only at named reads: `append_compaction` gates **first**, before
   validation reads, pack migration, and the session write lock
   (recovery itself takes that lock, so gating after it would
   deadlock rather than recover); scoped and runtime readers gate
   both when capturing off-lock and again at serve time, discarding
   a pre-recovery snapshot instead of serving it; and the
   traced sibling surfaces (auto-title, handoff summary,
   compaction-source capture, fork, replace/rewrite mutations,
   inflight save, delete options) recover their session first —
   all through the one recovery primitive, never by recursing into
   a gated entrypoint. A plan whose pending evidence is missing cannot take a
   blind reseat here either: it recovers from the durable intent or
   fences.
   Pending evidence is retained in memory so a lost intent file still
   leads to safe repair or fencing rather than a guess. Catalog-wide
   readers localize: they recover tracked sessions and serve unrelated
   sessions normally, and a fenced session stays listed with its last
   committed `last_seq`-derived count, never a fabricated one. Replay
   runs at the end of `Database::open`, after boot and collaboration
   maintenance and before inflight recovery, exactly as scoped-delete
   replay does, and is idempotent across repeated reopens.
8. **Packs, sidecars, and suffixes are preserved, not reinterpreted.**
   The publication republishes the same owner file shape as the plain
   rewrite it replaces: child packs, the snapshot sidecar, and retained
   frames keep their ownership and validity rules; a packed or
   overlaid `Task` row is never treated as proven safe by layout
   agreement alone; and rows appended after the intent was written
   (a newer-append suffix on both sides) survive replay unchanged.
   Ordinary `turn`/`after` scoped deletes keep their existing intent,
   splice, proof, and certificate behavior byte-for-byte in observable
   terms; this decision adds coverage for revision switches and
   truncates, it does not rebalance delete semantics.

   Revision-variant deletion (`session.deleteMessagesScoped` with
   `scope: "revision"`) is a separate scope: it keeps its existing
   guards, materialization, and commit shape, and this decision
   neither journals it nor claims its crash window closed.

## Platform scope and compatibility

- On Unix, the checked directory sync makes the intent durable before
  the publish, so the window is power-loss covered in the same sense as
  the scoped-delete intent.
- The stage blob carries the same platform scope as the intent:
  synced temp file, rename, checked directory sync where supported
  (Unix), best-effort elsewhere.
- On Windows there is no in-tree verified portable directory flush: the
  intent is still written (synced temp file, successful same-volume
  rename, best-effort namespace sync), so recovery covers process/app
  crash while the OS keeps running — the same app-crash contract the
  WAL `NORMAL` mode provides. Windows carries **no** power-loss
  namespace-durability guarantee, and no stronger claim is made.
- There is no DB schema change, no `PRAGMA user_version` change, and no
  public RPC or IPC change (protocol remains v11; request and response
  shapes are unchanged). An older binary cannot load a publication
  intent: the intent file's `deny_unknown_fields` rejects the
  `operation` sibling it does not know, so the session errors/fences
  fail-closed rather than being served from a stale index, deleted,
  or treated as a plain delete; a current-version run replays it
  when the user upgrades again. A completed operation leaves no
  intent behind, so this limitation applies only to the interrupted
  window.

## Consequences

- An interrupted `activateRevision` or `truncateFrom` reopens to one
  coherent side — the published branch/prefix with its known exact
  turn mappings retained (unknown ownership staying unknown, as in
  the baseline), active selection, and archived variants, or the
  intact old state with no leaked archive/abort/selection effects —
  in either read order, and a committed-but-unacknowledged operation
  is indistinguishable from a completed one because it is one.
- Replay ambiguity (equal ids, equal counts, equal metadata, drifted
  or corrupt targets) fences the one affected session instead of
  serving a guessed branch; unrelated sessions are unaffected.
- The cost is one bounded intent write per revision switch or
  truncate — plus, only when the archive payloads exceed the inline
  journal form, one synced content-addressed stage blob, removed
  after the intent unlink on completion. A history is never newly
  refused for its archive size.

## Alternatives

- **Clone the scoped-delete intent semantics onto switches** (treat the
  restored branch as "discarded ids reinserted"). Rejected: the delete
  payload's pre/post invariant (post ⊂ pre) is load-bearing for its
  by-id replay, versions, and certificate; stretching it to swaps
  would corrupt the delete path's proof obligations.
- **A second, revision-specific journal file.** Rejected: two pending
  journals mean two replay orders, two gate sets, and a new answer to
  "which intent wins" when both exist; the brief and the codebase both
  point at one publication primitive.
- **Roll back by republishing the old transcript on recovery.**
  Rejected as the primary mechanism: the pre-publish file is gone by
  definition on the forward path, and republishing a reconstructed old
  state would need the same target evidence replay uses to decide —
  at which point applying forward is strictly simpler and keeps newer
  appends. The never-published path needs no rollback at all; it only
  clears the intent.
- **Reseat from the live file on any mismatch** (the strict-repair
  fallback ordinary deletes use). Rejected for these operations: a
  reseat can prove file/index agreement but cannot prove the target
  branch's `turn_id` mapping or active selection from the payload
  alone, so it would silently null or mislink restored rows — exactly
  the failure this decision exists to fence.

## Settled representation and evidence

The representation is settled in the host-core candidate; Decisions
2, 3, 5, and 7 above record the rationale:

- **Shape**: schema stays 2 with `deny_unknown_fields`; one additive
  `operation` sibling (`Option<PublicationPlan>`, serde default /
  skip-`None`). Old files without it load as the unchanged delete
  intent; the self-check domain separates the two kinds.
- **Evidence**: pre/post content chains over the full `MessageRecord`
  serialization (not index columns), separate pre/post compaction
  chains, pre/post id digests, the effective pre basis (deduped,
  snapshot-overlaid), the explicit known-only turn map (DB wins),
  archived branches in full with `Refresh`/`Mint` (target family's
  branch first), post- and pre-publication family row plans with
  stable minted row ids and post tuple proof for identical id
  sequences, the abort turn id, retire roots, and the touched root.
  Oversize archive payloads and turn maps ride in the stage blob
  instead of the journal (`StageRef` digest/offset/len per segment;
  whole-file digest names the blob; no path is ever journaled), so
  the 16 MiB journal bound no longer caps archive size.
- **Ordering/wiring**: both entrypoints drive the one common
  publish-and-commit funnel (stage → bounds check → pending mark →
  durable intent → rename → archive appends to the plan → checked
  sync of the revision appends → one scoped `synchronous=FULL`
  transaction → intent cleared only after commit → stage removed);
  replay dispatches on the presence of a plan, verifies all stage
  evidence before any logical write, reseats only from the exact
  verified snapshot rechecked in-transaction, appends each archive
  record exactly once (a retry finding it already latest writes
  nothing), and fences on any evidence mismatch with no blind
  reseat. `list_message_revisions` and `session_context_state`
  carry the Decision 7 same-process gate. The durable turn map is
  scoped to post-publication ids (replay merges the current DB
  snapshot in-transaction for suffix ownership); the operation
  verifies it owns the pending-evidence slot before publishing —
  a foreign slot refuses pre-publication, never a post-publish
  panic — and the live branch's own variant on activation is the
  valid stamped row, else the unique DB-active row.
- **Evidence run**: the focused host-core publication durability
  suite (36 tests: the original post-publish/post-commit crash,
  in-process abort, identical-ids, tamper-fencing, missing-target,
  suffix, namespace-sync, protected-row, and pre-publish cases for
  both operations, plus unstamped DB-active grown `Stored` revision
  in normal and crash paths, durable turn-map scoping to post ids,
  foreign pending-evidence refusal before publish, a >16 MiB archive
  branch through activate/truncate/reopen and a post-publish crash
  replaying from stage, stage failure refusing before the pending
  mark, `append_compaction` recovering before writing, replay after
  a DB abort not growing the revisions file, broad sibling surfaces
  recovering first, a mutation between replay verify and apply
  fencing, and corrupt/missing stage fencing without an append,
  plus pre-intent and post-clear orphan reclaim at open (with
  repeated clean reads performing zero stage-directory scans),
  preservation of active-intent/fenced and corrupt-intent
  blobs, writer-standdown under contention, checked clear-intent
  sync failure propagation, session-deletion retention when that
  clear fails, bounded-chunk streamed staging/load, and stage
  ranges beyond EOF failing before any read)
  passes, together with the retained regression suites recorded in
  the delivery report.
- **Final validation** (base
  `adaa915d4639d09f689c52429e5ed1194e0a38af`; macOS, own target
  directory, rustc/cargo 1.94.1, Node 24.12.0): the durable
  regression first ran 1 passed / 13 failed, then 36 passed; the
  stage lifecycle first ran 29 passed / 7 failed, then 36 passed.
  `cargo fmt` passed; `cargo clippy` exited 0 with four warnings
  (type complexity at `sessions.rs:7615`, too many arguments at
  `transcripts.rs:1888`, useless `into` at `transcripts.rs:3854`,
  and a needless borrow in a test at line 576) — not
  warning-free; the own host build passed. The default full
  host-core run was 1812 passed / 1 failed / 10 ignored, the
  failure being the unchanged
  `review::tests::a_long_file_with_one_edited_line_records_a_real_hunk`
  deadline failure at `review/tests.rs:277` (isolated pass,
  0.13 s); the entire controlled run
  `cargo test -p host-core --locked -- --test-threads=1`
  (no filters or relaxations) was 1813 passed / 0 failed /
  10 ignored in 733.36 s. The host NDJSON smoke finished
  25/25 with 2 live cases skipped, after an initial failure for
  a missing runtime prerequisite was resolved by reusing the
  main tree's prebuilt shared/agent-runtime outputs through
  ignored temporary symlinks (removed afterwards); the
  transcript-cache append/read/navigation/sidecar/restart
  checks passed, and `git diff --check` passed. No real
  provider, app, Electron, or `verify:ui:*` run is claimed;
  independent final process-injection / integrated JS / E2E
  validation remains caller-owned, and the linked scenario
  stays NOT RUN.
- **Explicit evidence gaps** (no dedicated crash tests yet): a crash
  at child-pack activation, corrupt/missing target branch recovery
  beyond the missing-target refusal, truncate newer-append suffix
  shapes beyond the switch case, compaction-chain tamper, and
  other-family drop replay. These remain open scenarios in
  E2E-HISTORY-revision-publication-recovery.
