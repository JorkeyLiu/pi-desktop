# ADR session-storage-delegated-histories: Independent delegated histories in the owner transcript

- Status: Accepted
- Amends: ADR 0335 (scoped reads and the delegation overlay), D119 (transcript
  file store), ADR 0279 (resumable delegations)

## Context

A session transcript interleaves the owner's (main) rows with delegated
child rows: every `Task` launch, the child's messages, and every
`Task(resume)` continuation of the same chain. Child tool bodies (file
contents, command output, search dumps) dominate transcript size, yet most
reads do not need them: the main display skips child payloads, the runtime
needs full bodies only for the chain it is about to resume, and checkpoint
proofs over the main prefix never need child rows at all. Reading them
inline forces every consumer to load and parse the whole interleaved file.

Two compatibility facts constrain any split:

- Transcript readers skip unknown line `type`s and tolerate a torn trailing
  line. A build that predates compact child references would therefore
  silently drop every delegated row if it ever rewrote such a file.
- The database already refuses a schema newer than the build supports
  (`crates/host-core/src/db/repositories.rs`, "database schema version …
  is newer than supported"). That refusal is the only existing boundary
  that stops an older build from opening a profile before it can damage it.

## Decision

### One owner file, compact references, derived layout

The owner session file `sessions/<sessionId>.jsonl` remains the single
authority for existence and physical order. In transcript schema v2:

- Parent (`main`) message lines and compaction lines stay inline and
  unchanged: `{"type":"session","schema":2,…}` header, then inline rows.
- Each child message line is replaced, at its exact physical position, by a
  small persisted reference line carrying identity and ancestry/Task
  metadata only (message id, role, tool name, error flag, parent and nested
  parent call ids, call/delegation/resume ids, announce order, context
  anchor, creation time), the shell facts computed once at write time
  (`hasContent`/`hasThinking`, read-tool `toolArgs` and
  `readResultLineCount`, original `meta`, and the optional bounded-MAIN
  display facts hint `childFactsHint` on eligible single-block shapes,
  derived from the record at pack time), plus the frame locator
  `gen`/`pay`/`off`/`len` (pack generation, SHA-256, offset, length). It
  carries no content blocks.
- Full child bodies live in append-only, owner-scoped payload pack
  generations `sessions/<sessionId>.children.gen<N>.pack`. A frame is the
  exact bytes of the legacy `{"type":"message",…}` line. Appends go to the
  current generation; migration and rewrites publish a fresh generation
  and delete superseded ones after the owner swap. Publication order is
  mandatory: append frame, fsync pack, then append the reference line and
  fsync the owner file. A crash between the steps leaves unreachable
  orphan pack bytes, never a dangling reference; an incomplete final
  reference line is a torn tail, recovered (truncated) before the next
  append and dropped at migration — never acknowledged content.
- The layout index is derived state only: it is rebuilt from the owner
  file (references populate the same parallel arrays as message lines) and
  its cache version is bumped so a pre-v2 cache is discarded. No second
  persisted index is introduced; delegation runs are resolved from layout
  facts on demand.

A file with no child rows stays schema v1 until a child append or a rewrite
publishes v2. First-use migration converts one session at a time under the
per-session write lock (pack fsynced before the owner rename, existing
references repacked into the new generation, never copied pointing at a
deleted one); a failed migration fails the read and leaves the file
untouched. Rewrites publish a fresh generation before the new owner file
and reclaim superseded generations by construction. Deleting a session
removes every pack generation with the owner file. The per-session write
lock is in-process only: the supported deployment is one host per data
directory (the single-writer invariant); concurrent writers on one data
directory are unsupported.

Corruption fails closed: an unknown reference version, a missing or short
pack, a frame SHA-256 mismatch, unparseable frame JSON, or a ref/frame id
mismatch is an error, never a truncation and never a partial transcript
served as complete. A catalog of the exact rules is in
`docs/spec/03-runtime/04-data-storage.md` §2.1.

### Delegated ownership is not an independent session

A delegated history is not a separate session: it has no session row and no
transcript file of its own. Its rows live in the owner transcript, indexed
per owner through the persisted compact references and the derived layout.
All runs of one chain — the root launch and every `Task(resume)`
continuation, including nested delegations started by the child — resolve
to one logical child session keyed by the chain's stable root delegation
id (the root dispatch's `delegationId`, falling back to its `Task` call
id), under the owner's stable session id. Resuming continues that same
chain; it never mints a new root.

This preserves the existing distinction, unchanged by the storage split:

- **Delegated rows** are created by a `Task` launch inside an owner
  session, keep their `parentToolCallId` lineage, and are reported to,
  waited on, and woken through that owner. A user-initiated continuation
  of a settled leaf runs independently — it preserves its logical parent
  context and never auto-wakes ancestors — but it remains a continuation
  of the same delegation chain in the same owner file, not a new session.
- **Independent sessions** are separate session rows with their own
  transcript files (for example a fork or a user-opened session). They are
  never merged into an owner's delegation chain, and an owner's chain
  never appears as a session in the session list.

### Scoped reading and lazy hydration

Reads select before they resolve; only selected child rows ever touch the
pack, and identity-only probes (`find_message_position`, layout scans)
read the reference line alone with zero pack I/O.

- **Main projection** (renderer display, checkpoint capture): parent rows
  and the full compaction chain; `child_ref` lines are skipped from the
  reference alone. Structurally, no child body is read.
- **Runtime projection** (sidecar cold start, `session.get` with
  `runtimeProjection: true` on an unbounded, unscoped read only): parent
  rows full; child non-tool rows full (including the final assistant
  report); child `Task`/`TaskWait`/delegation-start, referenced-parent,
  and duplicated-call rows full; the four read tools
  (`Read`/`Glob`/`Grep`/`BrowserPreview`) keep their exact `toolArgs` and
  carry `readResultLineCount` on the existing `childPayloadSummary`
  marker so read-file/line statistics survive without the body; every
  other child tool row is a marked shell (identity and threading facts
  kept, body removed, row never omitted). Rows are never omitted, so
  physical order, cursors, and counts are unchanged. A projected row must
  never be written back; writers already refuse `childPayloadSummary`
  rows.
- **Lazy hydration**: when a consumer needs a body the compact seed lacks
  — `Task(resume)` seeding above all — the runtime fetches the full chain
  through the existing unbounded `historyScope: { kind: "delegation", id }`
  read (whole connected chain in physical order plus `historyContext` and
  `historyRuns`, resolved from any `delegationId` or `Task` call id in the
  chain; unknown id answers `{ session: null }`). Fetched rows replace
  seeded rows by id in memory; order is the cold seed's physical order
  with live rows after it. A failed fetch, `session: null`, or a scope-echo
  mismatch is a hard error for that resume — never a degraded or empty
  seed. There is no prefetch of all chains at cold start.

### Checkpoint proofs: main-only for new records, legacy mixed forever

`prefixDigest` remains an opaque string; the proof scheme is carried by
its tag:

- **Legacy (mixed)**: `sha256:<hex>` over every live row, parent and child,
  through the anchor. Every pre-existing source-bearing checkpoint keeps
  exactly this meaning forever. It validates only against a full mixed
  read and is never re-interpreted as main-only.
- **Main-only (v1)**: `sha256-main-v1:<hex>` over the parent-only
  subsequence, domain-separated so it can never collide with a legacy
  digest. New captures always use v1, anchored at the last parent row.

Chains containing any non-v1 record, an unknown tag, or an anchor absent
from the main slice take the full mixed-read slow path
(`checkpoint_proof::needs_full_read`); purely v1 chains validate fast from
the main slice alone. An unknown tag never validates on either path.
Mixed chains validate per record, `baseCheckpointId` must name the last
validated record, and undo/rebuild records follow the same per-record
dispatch. No checkpoint is silently invalidated or dropped by the split —
see `docs/spec/03-runtime/04-data-storage.md` §2.1 and
`docs/spec/03-runtime/06-host-rpc-protocol.md` (`session.getCompactionSource`).

### Retained-pack splice and off-lock delete preparation

A scoped (`turn`/`after`) or tail delete may keep unrelated retained
`child_ref` rows in place instead of materializing and repacking the whole
transcript, but only under fail-closed predicates; any doubt takes the
existing full rewrite/reseat path, mutation-free:

- the layout describes the whole owner file (identity+length, no torn
  tail), physical ids are unique, and the discarded ids form one
  contiguous physical range containing no `child_ref` row;
- pack coverage is exact for every generation the file references;
- every retained frame passes the same acceptance the full read applies —
  SHA-256 over the frame bytes plus a strict shape decode (field types,
  id match, derived index columns `role`/`tool_name`/`is_error`/`text`/
  `created_at`/`streaming`). A hash-valid but shape-malformed frame
  (wrong role/content shape) is rejected exactly as deserialization
  would reject it; hash or id checks alone never widen acceptance.
  The one exception is the aggregate retained proof (supplement below):
  on the ordinary explicit scoped `turn`/`after` paths, retained frames
  an independent complete verification in this process already proved
  may be covered by that proof instead of being re-read, while every
  other splice path keeps the per-frame acceptance above unchanged;
- stored index rows match that projection for every survivor (drifted
  columns fall back to the reseat that repairs them);
- no snapshot overlay changes a retained `Task` launch row, except the
  proven-safe preservation case below on the ordinary explicit scoped
  `turn`/`after` pure-discard path (every other splice path keeps this
  refusal), no retained compaction anchors into the discarded range,
  source-bearing compactions anchoring after the cut stay ineligible, and
  compaction restamp identity is byte-for-byte. Historical rebuild chains —
  producer-shaped source-bearing records plus source-less legacy no-ops —
  are preserved verbatim when their anchors survive; eligibility is a
  property of the chain, never a count threshold.

Preparation may run off the global RPC lock for `session.deleteTailFrom`
and `session.deleteMessagesScoped` (`turn`/`after` only; `revision`,
legacy ids-only, and direct host-core callers keep the locked path):
per-session admission is taken before the shared heavy bound, the work is
deadline-bounded, and the global lock is never held across the expensive
stream. The proof is bound to an exact source stamp captured before the
stream (owner identity/length/mtime plus every pack generation and the
snapshot sidecar) — not merely the delegation-runs owner stamp. Commit
reacquires locks in the frozen AppState → session-write order, reruns the
database guards fresh, and rechecks the stamp under the session write
lock; a moved source retries or falls back, never publishes stale bytes.

A nonempty Task snapshot sidecar does not by itself make a `turn`/`after`
splice ineligible — snapshot semantics are never bypassed, they are
decided by the splice proof itself (this supersedes the earlier blanket
exclusion recorded here): a producer-shaped overlay over a retained
inline `Task` row is proven safe to preserve in place — this pure
discard leaves the retained inline raw launch bytes and the existing
accepted exact-`(callId, delegationId)` overlay unchanged, with no fold
into the owner and no opportunistic sidecar prune, so the settled report
is neither duplicated into the launch row nor rewritten merely because
unrelated rows were discarded; effective readers apply the preserved
overlay, and a late accepted snapshot, a checkpoint capture, or a
restart keeps following the same effective-row semantics. This ownership
split is deliberate: the sidecar entry stays the authority for the
settled report until a path that actually rewrites the row folds it in,
at which point the owner becomes the authority and the decided entry is
pruned. A discarded launch keeps its sidecar entry, and inline
`Task` rows proven to have no accepted overlay entry need no Task-row
read — packed `Task` rows never take that shortcut, because their
`(callId, delegationId)` pair has no derivation independent of the owner
ref. Any other overlay shape declines the proof. Full, legacy, and
fallback rewrites still fold the effective kept snapshots into the owner
and prune the decided entries; a required single-message edit still
forgets its entry; dropped-launch entries survive under the existing
revision semantics; and session removal still expunges the sidecar.
Above the 32 MiB append-fold ceiling a safe ordinary discard no longer
promises reclamation of the decided entry — full rewrite, mandatory
forget, and session deletion remain the reclamation paths. No sidecar or
transcript format, cache, public API, or migration changes: all
source-stamp, exact-pair, producer-shape, packed/non-producer, index,
and retained-proof gates stay exactly as they were. Survivor-empty
`revision` splices keep the blanket sidecar exclusion. For the declined
`turn`/`after` case the expensive full
materialize/repack runs off-lock under the store flush admission instead:
capture owned guard facts, materialize with the snapshot overlay off-lock,
publish through the stamp-guarded rewrite funnel, and reseat the index in
a detached watcher so cancelling the caller cannot strand a published
file with a stale index. Dropped revision families still take the locked
archive path. This full path reads and repacks by design: it makes **no**
zero-parse/zero-read claim. The zero retained-deserialization claim
belongs only to the splice path above (a proof-hit splice additionally
reads no retained frame body), pinned by test-only read counters;
it is not a claim about the full path, the strict fallback, or true
reads, which verify the frames they touch,
(`pack_bytes_read`, `pack_frames_read`, `pack_record_deserializes`) and
barrier tests proving unrelated sessions/settings proceed while a large
preparation is paused, a concurrent append forces retry, and cancellation
leaves no temp file and no mutation.

Revision activation/deletion stays on the locked path with full branch
materialization — no revision pack splice. Only its index reseat narrows:
inside the commit transaction, a prefix that is record-identical between
the live and combined transcripts, duplicate-free, and matching the
stored projected columns at contiguous seqs is kept in place, and only
the suffix is deleted and reinserted (FTS triggers clear the suffix
rows). Drift, snapshot/live divergence, or duplicate ids fall back to
the full reseat that repairs the index. This removes the unconditional
whole-history DELETE/reinsert (and FTS re-tokenization) from revision
switch/delete without changing transcript bytes, canonical positions,
or rollback semantics. Off-lock scoped-full preparation errors are
likewise never surfaced directly: captured DB facts (running-turn
status, ownership) are not covered by the file stamp, so any preparation
refusal falls back to the locked path, which re-decides with identical
wording.

#### Supplement: aggregate retained proof for scoped splices

An ordinary explicit scoped `turn`/`after` delete may reuse an
aggregate proof over its retained packed frames instead of
re-reading them. This supplement records that decision and its accepted
visibility boundary; the normative predicates stay in
`docs/spec/03-runtime/04-data-storage.md` §2.1/§5.

- **Creation.** A proof is established either by the rewrite funnel
  publishing the transcript, where each frame was serialized from the
  record being published and its index columns projected from that same
  record, or by a strict explicit `turn`/`after` splice preparation. No
  ordinary read path seeds a proof: a whole-history read verifies the
  frames it resolves for itself and registers nothing. When no proof
  hits, the strict preparation hash/shape-verifies every retained frame
  end-of-preparation source-stamp recheck passes, the verified
  digests are established in memory only under that original key
  (`store_digest_with_captured_key`, non-publishing) — a source that
  moved during the work leaves the recheck unequal and registers
  nothing. Off-lock preparation holds no lock and its commit may
  still refuse, so it never publishes durably: a preparation whose
  commit never lands leaves no sidecar behind. Durable publication
  happens only on the locked splice commit, after its rename
  succeeds, re-registering the same digests under the post-rename
  source key (again only when the re-capture at registration still
  matches), or in the locked rewrite funnel — so a later delete can
  reuse them across a restart only for splices/rewrites that
  actually landed.
- **Evidence.** One bounded aggregate per session. The planting
  key captured before verification is still the exact source key
  (owner identity/length/mtime plus every pack generation stamp):
  a proof is stored only when a re-capture still equals it. The
  reusable evidence under that key is narrower: a digest over the
  ordered packed refs (identity `(id, gen, off, len, pay)` plus
  call/tool/lineage/hint metadata) in physical order, and a digest
  over the ordered derived index columns. Digests only — no frame
  bodies and no copies of child history are retained, resident size
  per session is constant, entry count and aggregate evidence bytes
  hashed per lookup/store are bounded. A planted proof is also
  persisted as a versioned, self-checked sidecar (schema 2;
  `<session_id>.retained-proof.json`, atomically replaced) holding
  only the session id, the pack generation stamps, those digests,
  and an unkeyed checksum over them — no owner stamp, no paths —
  so it can survive a restart, including across owner-only
  appends: it is disposable derived state (deleting or corrupting
  it only costs the strict pass), never a message fact, admitted
  after a restart only through the same pack-stamp plus
  packed-digest fence as a memory hit — a missing, corrupt,
  wrong-schema (including schema 1), self-check-failing, or
  pack/digest-mismatched sidecar is a plain miss — and dropped
  with its session (sidecar and its publication temps). The sidecar
  is read only through a bounded regular-file read: a symlink
  (final component), a non-regular path, an oversize or non-UTF-8
  file, and growth past the bound during the read are all plain
  misses, and source stamps likewise require regular files. Proof
  keys carry the data directory as a `PathBuf` end to end — never a
  lossy string conversion — so non-UTF-8 data dirs key, compare,
  and open exactly. Schema 1 sidecars are never migrated or seeded
  into schema 2: there is no conversion on load, startup, or
  ordinary read, so a missing, proven-less legacy, or schema-1
  durable state still pays the strict first validation; only the
  next durable publication (locked splice commit or locked rewrite
  funnel) rewrites the sidecar as schema 2. The database is a
  drift check, never the proof's source.
- **Hit conditions.** A lookup recomputes the ordered packed-ref
  digest from the current layout and compares it against the proven
  digest under the current pack stamps (exact pack
  generation/stamp equality for the same session and data
  directory); the owner stamp is deliberately not part of the
  reusable evidence, so appends that only extend the owner (inline
  rows, checkpoints — e.g. repeated `appendCompaction` writes)
  carry a proof over a restart instead of defeating it. That does
  not loosen the splice itself: the caller's full operation fence
  (owner+packs+snapshot source stamp rechecked at preparation end
  and at commit, pack coverage, checkpoint restamp identity,
  ownership) still guards every splice, and the caller revalidates
  stored index rows against the columns digest before committing
  (inline survivors are compared row by row in the same pass, so a
  packed proof hit never masks inline drift). Any repack,
  pack-stamp move, in-place pack edit, or ref tamper — identity or
  metadata (call id, tool name, nested parent, hint) — moves the
  packs or the digest; any missed, stale, oversized, or mismatched
  proof runs the original strict per-frame verification whose
  verdict is unchanged. The identical fence governs a durable
  sidecar hit after a restart (valid self-check, stored pack
  stamps exactly the current packs, stored packed digest exactly
  the current refs' digest) before that same columns revalidation
  applies.
  The same streamed revalidation serves an eligible strict miss:
  preparation folds both digests during its sole verification pass
  and retains no packed columns map, and commit streams the stored
  rows (borrowing each text value for one row at a time), compares
  inline survivors row-by-row in the same pass, and checks the stored
  packed columns against the same-pass, frame-derived columns
  digest — refusing to the full reseat on any mismatch, so the
  database remains a drift check and never the digest's source.
  Preparations that fold no digests (tail/revision, legacy,
  over-bound, or empty retained sets) keep the per-row columns
  comparison exactly as before. One tightening rides along: on
  every digest path a stored packed `is_error` outside 0/1 refuses
  as drift (the schema has no CHECK on the column, and folding any
  nonzero value as `true` would let a stored `2` match a
  frame-derived `true` digest); the former proof-hit coercion
  accepted that case, and no digest path accepts it now.
- **Accepted visibility boundary.** A frame whose body alone is corrupted
  in place at the same length with its reference and file stamp preserved
  is not detected by a proof-hit splice; the splice neither serves nor
  alters that body, and the row fails closed when it is next truly read,
  resumed, or materialized. Corruption visibility therefore moves from
  splice time to that later true access for a completely unrelated
  retained sub-history — an explicit, user-accepted trade-off, not
  tamper protection, and not a claim that any other path reads zero
  frames. Persistence does not move this boundary: a same-length,
  same-stamp body corruption is likewise detected only at the next
  true read after a durable (post-restart) hit, never at splice time.
  True reads keep full integrity on every path. The sidecar
  self-check is an unkeyed checksum, not a MAC or signature: it
  catches corruption and single-field edits that do not recompute
  it, but a local writer who recomputes it is inside the same
  trusted local boundary as the transcript files themselves. Even
  a self-check-valid sidecar grants nothing beyond the fences
  above, and frame bodies are hash/shape-verified only at plant
  time, on the strict fallback, and on true reads — a proof hit is
  never evidence about a retained body it did not read.
- **Scope.** Only the ordinary explicit scoped `turn`/`after` paths that
  revalidate stored columns against the proof may reuse it. The tail
  splice, legacy ids-only deletes, and `revision` deletions are not
  widened: tail and legacy keep strict per-frame verification, and
  survivor-empty `revision` splices keep their sidecar exclusion and,
  with no sidecar, still verify every retained frame strictly.
- **Delete-options menu.** The read-only delete-options light projection
  prefilter-skips a packed frame only for a row proven non-`Task` by
  every source (the ref says non-`Task`, no layout task entry claims the
  row, and the indexed row agrees on role/tool name). Packed `Task` rows
  are never prefiltered — their `(callId, delegationId)` pair has no
  derivation independent of the owner file — and any missing, incomplete,
  or disagreeing identity reads the frame and lets the existing overlay
  validation decide, falling back to the full result on divergence. The
  observable menu answer is unchanged.

#### Supplement: scoped-delete intent recovery and connection-local certificate

An ordinary explicit `turn`/`after` scoped delete publishes the
transcript file before its index transaction (§5 of the storage
spec). Death — or an in-process commit failure — between the rename
and the commit would strand stale index rows behind a file that no
longer contains them. This supplement records the decision to close
that window for those paths only; the normative predicates and
invariants stay in
`docs/spec/03-runtime/04-data-storage.md` §2.1/§3/§4.8/§5.

- **Intent, not authority.** One transient, bounded, self-checked
  intent file per in-flight delete
  (`<sessionId>.scoped-delete-intent.json`, schema 2) is written
  durably inside the session write lock before the transcript
  publish and unlinked only after the index commit is durable
  (scoped `synchronous=FULL` commit on that transaction, prior mode
  restored exactly; no global WAL checkpoint). A normal complete
  delete leaves no intent behind. The intent is small: pre/post
  source stamps, constant ordered-identity digests and counts for
  the pre/post physical sequences (never a whole survivor id
  list), the exact scoped discarded ids with their pre positions,
  and the exact retired roots. An over-bound payload errors before
  publish on every platform — never a silent fallback publish
  without crash coverage. The intent is a one-operation crash
  journal: never a new per-message history authority, never a
  permanent mirror, no content, and no ordinary read serves message
  facts from it — the transcript file remains the authority.
- **Publish and clear order.** Intent-carrying publish paths
  (splice and full rewrite funnel alike) checked-sync the directory
  on Unix (intent, pack, and owner), and DB durability precedes the
  clear everywhere. A finish failure after the commit keeps the
  session fenced with its pending evidence retained for idempotent
  replay; the fence never dissolves into a stale success.
- **Recovery.** Open-time replay runs last inside `Database::open`,
  after boot/collaboration maintenance and before inflight-message
  recovery can read a stale index; failures fence the session
  in-process. No entrypoint in that set — history/indexed reads,
  legacy search, search-context, appends, further deletes,
  revision/history writes, inflight recovery — serves or mutates on
  a stale index while an intent is pending or a session fenced; each
  completes recovery for its scope first or fails closed.
  Replay recomputes ordered-identity digests/counts over the live
  file and stored sequences (full, or exact prefix with an identical
  newer-append suffix on both sides) and applies by discarded id
  only for exact pre/post, treats exact post on both sides as
  already-applied and exact pre on both sides as not-published
  (clear only), and strictly reseats against the live file for
  everything else. Every by-id branch proves intent structure
  (positions/disjointness/reconstructed pre-digest) and verifies
  all survivors against the live file, with verify+write under one
  `BEGIN IMMEDIATE` (FULL) transaction; only roots absent from the
  live file retire on any branch. Intent discovery is the one
  directory scan at open; afterwards pending intents are tracked
  connection-locally with exact-path checks per targeted/candidate
  session, catalog search excludes still-unresolved sessions
  locally, and the session list keeps them discoverable with
  their actual last committed `last_seq`-derived count (never a
  fabricated zero; id/title/model/timestamps are `sessions`-row
  facts, not transcript-derived, and the summary carries no
  message content) instead of failing wholesale or hiding them
  from whole-session deletion. Safe replay preserves DB-only turn links,
  untouched revision families, survivor `mid`/`streaming`/`text` on
  the by-id path, and newer appends; the current file is always the
  authority and a stale plan is never applied to drifted state.
  Within the process, pending evidence (including retired roots) is
  retained in memory, so an intent missing from disk still leads to
  safe repair or fail-closed fencing. The one exception is a
  provably unpublished stale attempt (splice `Stale` before any
  intent write or rename): it undoes only its own pending-evidence
  install, restoring a prior payload-less tracked mark and leaving
  foreign evidence untouched, and it never undoes anything after a
  possible swap. Across a restart that memory is gone: a corrupt
  on-disk intent fences fail-closed, and an absent one leaves no
  journal to replay, so repair falls to the strict
  validation/reseat paths — an explicit limitation.
- **Certificate.** The companion certificate is connection-local,
  never persisted, bounded at 64 entries, and holds only the full
  source stamp (owner, every pack generation, snapshot sidecar)
  plus constant counters — `total_changes()`, `data_version`,
  `schema_version` — no ordered id vector and no per-message shadow
  state. The decision sample is bound before the row/status
  decision and revalidated inside the committing `BEGIN IMMEDIATE`
  transaction; planting follows independent strict validation plus
  a successful committed known-local transition. The settled
  counters are sampled inseparably with that transaction's
  successful COMMIT — immediately after COMMIT returns, before any
  hook or other work — so the commit's own deferred FTS flush is
  already included and no guessed tolerance is needed; the sample
  is admitted only when the external fences
  (`data_version`/`schema_version`) are unchanged between the
  in-transaction sample and COMMIT, and planting then requires
  exact equality with the settled counters. Any same-connection or
  external write between COMMIT and planting refuses the plant. The expected source stamp is the one
  returned from the known publish under the session write lock,
  compared at planting rather than rebased onto a stamp re-read
  outside that publish. Missing, stale, or post-restart state
  invalidates to strict validation. The inherited source-stamp
  collision/body-proof policy is unchanged: stamp equality is a
  fence, not byte proof, and body-only corruption is still caught
  at the next true read. No global FTS integrity gate exists: a
  certificate or row comparison does not certify FTS, counter
  movement proves nothing by itself, and ordinary deletes, replay,
  and tail cuts run no integrity-check, rebuild, or WAL checkpoint
  (the baseline trigger invariant; a global rank-1 gate measured
  a 20x cold regression and was removed). Direct FTS shadow
  writes are out of contract — they move `total_changes()` into a
  conservative strict-validation miss for the affected session,
  with no global detection or repair guarantee. The uncertified
  fallback stays expensive on cold/restart paths; no latency
  guarantee is made for it (storage spec §4.8).
- **Scope and compatibility.** Coverage is ordinary `turn`/`after`.
  Revision-only nonempty variant deletions are not fully
  journaled; the locked tail publishes are journaled on every
  branch — splice, packed-child funnel, and the plain
  `set_len` truncation, which writes its intent before touching
  the file (an intent-write failure refuses before truncation; a
  truncate failure fences and retains the intent for replay). No
  blanket exclusion or blanket coverage is claimed for
  tail/revision publishes beyond that scope, and no
  claim is made that all writes are transactional. There is no
  public-protocol change and no schema/`user_version` change, so
  nothing here is downgrade-blocking by schema: older binaries
  ignore the intent sibling and do not replay it, which is a
  compatibility limitation — an interrupted intent is recovered by
  a current-version run before downgrade.
- **Windows scope.** Windows writes the intent too: synced temp
  file, successful same-volume rename, best-effort namespace sync.
  That covers process/app crash while the OS keeps running —
  consistent with the app-crash durability SQLite documents for WAL
  `NORMAL` ([`PRAGMA synchronous`](https://www.sqlite.org/pragma.html#pragma_synchronous):
  committed data survives an application crash; only `FULL` extends
  that to power loss) and with OS file caching, which survives
  process exit but may lose not-yet-flushed data on system/power
  failure ([file caching](https://learn.microsoft.com/en-us/windows/win32/fileio/file-caching)).
  Windows therefore carries explicitly no power-loss namespace
  guarantee for the intent rename, and no verified portable
  directory-flush (`CreateFile`/`FlushFileBuffers` on a directory)
  guarantee is claimed; no deletion is refused for platform
  reasons. Unix keeps the stronger checked-sync guarantee above;
  the difference is a stated compatibility residual, not hidden
  coverage.

### Database version gate 27 → 28

Because a pre-gate build skips unknown `child_ref` lines and would
silently lose delegated rows on any rewrite, the database schema version
moved from 27 to 28 before the first schema-v2 transcript file was
published. The v27→v28 migration is stamp-only (no row changes, every row
preserved; fresh databases are stamped 28 directly) and keeps a
database-only `pi.sqlite.v27.bak` migration backup — which does not cover
transcript files and is not a substitute for the full pre-upgrade profile
backup in the upgrade guide. An older build refuses a schema-28 profile
at open ("database schema version 28 is newer than supported") instead of
reading or rewriting it, and that refusal runs before any transcript is
read.

Consequences for users and support:

- Downgrading after the gate is not a supported no-op: an older app will
  refuse the profile. Recovery requires restoring a complete pre-upgrade
  backup (database and transcript files together) — see
  [Session storage upgrade and recovery](/guide/session-storage-upgrade).
- Agents and tooling must never roll a user's profile back to an older
  build silently, and must never delete or rewrite `.children.gen<N>.pack` files
  or reference lines by hand. Any such operation needs the user's explicit
  instruction.

## Alternatives considered

- **Directory at the old transcript path** (owner file becomes a directory
  holding log and pack, so an older build fails to open it): fail-closed
  for appends and rewrites, but not for the older build's delete path,
  which removes the database row first and treats a failed file removal as
  a warning — the delegated data would survive with its index row gone and
  could later be resurrected as an orphan. It also needs the same database
  gate, so it buys no additional safety over references plus gate, at the
  cost of a second name to keep in sync in list/remove paths.
- **Separate child session files**: would make delegated histories look
  like independent sessions, breaking the ownership, wake-up, and
  resume-chain semantics above and duplicating session bookkeeping.
- **Keeping children inline and only projecting at RPC**: bounds the wire
  but still parses every body on every host read; main-display and
  checkpoint paths would keep paying for payloads they structurally do not
  need.

## Consequences

- Main display, checkpoint capture, and identity/layout scans read no
  child bodies; runtime cold start transfers shells plus the facts it
  provably needs, and pays full bodies only for the chain actually resumed.
- Physical order, message ids, cursors, and counts are unchanged on every
  read shape; existing unscoped, bounded, and scoped answers are identical
  for schema-v1 files, and schema-v2 files reproduce the exact logical
  transcript (ids, order, blocks, metadata).
- Storage gains pack generation files per session that has delegated rows.
  Backup, copy, and relocation paths must treat every generation as part
  of the session (copy/delete alongside the owner file) or delegated
  bodies are lost while references remain — which fails closed, never
  silently.
- The 27 → 28 gate makes the upgrade one-way for older builds; the upgrade
  guide and release notes say so.

## Validation

The invariants above are pinned by tests in the tree
(`crates/host-core/src/transcripts_child_pack_tests.rs`,
`crates/host-core/src/sessions/child_storage_tests.rs` — including the
fork-through-a-packed-child regression with remapped ids —,
`crates/host-core/src/rpc/runtime_projection_tests.rs`,
`crates/host-core/src/sessions/retained_proof_tests.rs` (the aggregate
retained proof: warm/cold hits, durable restart hits including
carryover across an owner-stamp-only change and repeated
checkpoint appends, pack-stamp and ref-metadata misses, ref
tamper, hash-valid malformed frame, body-only delayed detection
(warm and durable), self-check-failing and wrong-schema
(including schema-1) sidecar plain misses, oversize and non-UTF-8
sidecar strict fallback, non-regular sidecar/source-stamp
refusal, off-lock preparation staying memory-only until the
locked commit publishes, index-column drift, packed/columns
digest tamper in the durable sidecar, a raced source move, and
sidecar/temp removal on session deletion),
`crates/host-core/src/sessions/delete_durability_recovery_tests.rs`
(scoped-delete intent replay, certificate invalidation, and restart
strict fallback), and the runtime
resume/fetch tests under
`packages/agent-runtime/src/`).

Product-path evidence (base `366e3eb70`; tested source: uncommitted tree,
host sha `c4956c6b…`, rust sources `c2ed574d…`, JS aggregate
`af9d412f…`; darwin-arm64, node v24.12.0, isolated Electron/temporary
profiles): 8 rerun suites passed (rebuild, undo, transcript-delete,
nested-delegation 37/37, nested-fullstack 65/65, storage,
transcript-cache, subagents 82/82) and a dedicated storage drill passed
13/13 assertions. Scenarios SS1–SS8 are mapped against that evidence in
`docs/spec/03-runtime/23-nested-delegation-e2e.md` § "Session-storage
scenarios — evidence record". Limits: the drill chain is single-level
(no nested delegation, no `Task(resume)` model-request equivalence);
SS3 corruption beyond truncated-pack/unknown-version, SS4
resume-from-shells equivalence, and SS7 product-path fork/rewrite/delete
rest on the in-tree tests above, not on drill assertions; SS5's tampered
legacy base and SS6's pre-gate scan were not exercised by the drill.
