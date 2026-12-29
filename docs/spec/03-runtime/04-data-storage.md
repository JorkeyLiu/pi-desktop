# 04. Data Storage (Schema v28)

> **Supersession note (D670 / ADR 0343):** Plan and Goal are removed as modes, tools, approval workflows, settings, and product entry points. Schema v25 renames `sessions.mode` to `agent_id` (plan/goal/chat migrate to ordinary agent sessions) and scheduled `mode`/`operatingMode` to `agentId`; `plan_approvals` tables remain inert for non-destructive upgrade and no user artifact files are deleted. The mode / contract-mode / approval write paths below are the pre-removal historical record.

## 0. Ownership decision

**Rust host-core owns SQLite exclusively (D002), and the transcript file
store with it (D119). Plan/Goal artifacts and queue records are also host-owned
(D189); shell defaults are host settings (D190).**

- Node pi sidecar does not open the DB or transcript files directly
- Electron main does not write DB or transcript files directly
- All persistent app data — sessions, settings, providers, scheduled tasks,
  artifacts, notifications, audit — goes through host RPC. (v1 violation
  fixed: scheduled tasks previously lived in an Electron-owned
  `scheduled-tasks.json`.)

## 1. Goals

Local-first, recoverable after restart, sensitive data isolated — plus, for
schema v7, v8, v11, and v14:

1. **Lossless transcripts** — store the runtime message shape (content blocks),
   not the UI projection; UI shapes are derived at the RPC boundary.
2. **SQLite is an index, not a payload store (D119)** — message content lives
   in one JSONL file per session (codex/claude-code style): human-readable,
   greppable, copyable, and the database stays small no matter how much is
   chatted.
3. **High performance** — O(1) file appends, covering indexes for every hot
   query, integer times, single-writer WAL, no JSON scans on hot paths, and
   bounded renderer transcript reads even when a session contains very large
   message content.
4. **Extensible without migrations** where cheap (block vocabulary, JSONL line
   types, kv namespaces, `config_json` columns), **with migrations** where
   structural (new entities), versioned by `PRAGMA user_version`.

Project groups use the existing `kv` extension boundary rather than a new
relational schema. The host stores one JSON record per group in the
`projectGroups` namespace, shared memory in `projectGroupMemory`, and shared
instructions in `projectGroupInstructions`. The record contains the stable group
id, display name, ordered canonical roots, primary root, timestamps, and optional
`detachedPaths`. Removed roots without sessions stay in `detachedPaths` so an old
path project record is not recreated as a standalone legacy group. A removed root
with sessions is omitted from `detachedPaths` and remains readable as a standalone
legacy group; removing a root from group membership never deletes sessions or files.
Existing path projects are projected as legacy single-root groups at read time;
their path-scoped memory and filesystem instructions remain readable.
5. **Plan/Goal checkpoints are immutable host artifacts** with recorded path,
   hash, and size; the existing approval row also carries execution fields.
   Startup interruption is the process-epoch fence and no work is replayed.

### Delegation settlement snapshots

A completed `Task` tool call may still describe a running delegate. A later
terminal snapshot with the same session, message/call ID and delegation ID
replaces only that tool result and its display text. Existing metadata, message
order and index identity are preserved, including namespaced IDs after a
cross-session tool-call collision. A stale running replay, another delegation's
result or a later terminal replay cannot overwrite the settled snapshot. Other
duplicate appends retain their existing idempotent behavior. No schema migration
or transcript format change is required.

## 2. File layout

### User-selected storage location (issue #1213)

Settings → General → Storage can select an empty directory on a different
volume. A selected directory contains `data/` (the complete host/application
profile) and `browser/` (Chromium default and persistent plugin/browser session
state). The existing default directories remain unchanged until the user
explicitly migrates. Project files outside the application profile are not moved.

The original Electron `userData` directory remains the installation identity,
single-instance lock, and owner-only `storage-location.json` bootstrap anchor.
Chromium `sessionData` follows `browser/`; this preserves existing localStorage,
cookies, IndexedDB and persistent partition state by copying the complete old
profile. An explicit `PI_DESKTOP_DATA_DIR` still overrides the default and disables
settings-driven maintenance, since such profiles opt out of the installation lock.
A managed relaunch discards only the environment root published for child services
through the internal `--pi-managed-storage` argument before reacquiring the lock.
The location is machine-local and never part of cloud configuration sync.

Migration is cold: the accepted settings action journals pending work, then uses
existing ordered shutdown to settle turns/outbox and stop writers. The next launch
points Chromium `sessionData` at a temporary directory, then opens only a
sandboxed, nonpersistent maintenance window before importing the application
composition root. The default session initializes with that first window, so it
must not be inside a profile the job is about to copy or clean. It inventories bytes/files, checks free space, streams
the copy, preserves permissions and internal/external links, and SHA-256 verifies
both source and copied files. An interrupted copy may be retried only with its
matching ownership marker; nonempty/unrelated destinations and overlapping roots
are rejected. The stable installation lock prevents competing managed launches.

Rust's offline `--relocate-data <old-root> <copied-root>` mode owns structured
path relocation in the copied SQLite index, transcripts/revisions/checkpoints,
outbox, installed plugin registry and agent capability metadata. It does not boot
RPC, upgrade schemas, recover turns, or sweep scratch. It changes only known
path-bearing fields under the old root. External projects, dev/builtin plugins,
narrative text, commands, source code, secrets, and arbitrary plugin-private formats
are preserved. Credentials and their machine key migrate as bytes with their
permissions. SQLite ownership stays exclusively in Rust.

Only after validation/relocation succeeds is the flushed bootstrap pointer
atomically replaced. Errors keep the old profile active and visible in settings;
retrying the same destination uses the failed job's ownership identity. A crash
before publication leaves pending work to recopy from the source. An unavailable
selected volume refuses startup rather than creating a blank profile elsewhere.
Original directories remain explicit backups. Deleting these requires a separate
settings confirmation after checking new-location functionality, including plugins
that may own absolute references the host cannot safely rewrite. Backup cleanup
preflights every root and protects active storage and bootstrap/lock files.

Cache cleanup is a separate confirmed cold-restart operation. Its filesystem
allowlist is `cache/`, `plugins/cache/download/`, `plugins/cache/backup/`,
`openable-attachments/`, and Chromium's Cache/Code Cache/GPU/shader cache
folders in the default profile and persistent partitions. Intermediate or leaf
symlinks cannot redirect cleanup, even within the same profile. It never clears
cookies/localStorage/IndexedDB, transcripts, attachments, secrets, scratch,
review snapshots, plugin code/data, models, configuration, or logs. Partial cleanup
failure remains observable, retains active roots, and can be retried.


A packaged installation keeps this tree in `~/.pi-desktop`. A development build
keeps the same tree in `~/.pi-desktop-dev`, because a shipped app and a
`pnpm dev` host are two installations that have to run at the same time (D599,
ADR 0094). `PI_DESKTOP_DATA_DIR` replaces either root outright and is resolved
to an absolute path before it reaches host-core as a child-process variable.

```text
~/.pi-desktop/
 ├── pi.sqlite            # index database (WAL: + -wal/-shm) — host-core only
 ├── pi.sqlite.v6.bak     # archived pre-v7 database (D119 breaking reset)
 ├── pi.sqlite.v8.bak     # exact readable backup before v8→v15 destructive work
 ├── pi.sqlite.v9.bak     # exact readable backup before v9→v15 destructive work
 ├── pi.sqlite.v10.bak    # exact readable backup before v10→v15 destructive work
 ├── sessions/            # transcript file store (D119) — host-core only
│    ├── <sessionId>.jsonl           # live transcript (header + messages)
│    ├── <sessionId>.jsonl.layout    # disposable, versioned byte-offset cache
│    ├── <sessionId>.revisions.jsonl # regenerate branches, append-only
│    ├── <sessionId>.snapshots.jsonl # delegation Task snapshots (ADR 0335, schema 1; append + amortized fold)
│    ├── .snapshots.lock             # one shared stable cross-process sidecar write lock (never renamed/replaced/unlinked)
│    ├── <sessionId>.inflight.json   # streaming reply checkpoint (D299), transient
│    └── <sessionId>.scoped-delete-intent.json # transient scoped-delete crash journal (§2.1), absent after a complete delete
 ├── secrets/             # encrypted secret blobs + .machine-key (unchanged)
 ├── config-sync/         # encrypted sync base/pending bundles — host-core only
 ├── attachments/         # content-addressed blobs (sha256 name), refs from messages
 ├── plugins/             # code + data + registry.json (unchanged, spec 07-11)
 ├── logs/                # NDJSON app/<category>, host/<category>, agent/<category> logs
 ├── cache/               # disposable caches
 ├── crash-dumps/         # local Crashpad minidumps (never uploaded; D602)
 ├── crash-dumps.json     # last-reported dump mtime (best-effort marker)
 ├── review-changes/<sessionId>/<snapshotId>/
 │    ├── before          # bounded pre-tool bytes, when reversible
 │    └── meta.json       # path, hashes, diff state, and ownership
 └── scratch/<sessionId>/ # per-session agent temp files (D114), including
                          # composer pasted files under pasted/ and replayed/
                          # image fallbacks — deleted
                          # with the session; startup sweep removes orphans
                          # and stale dirs
```

One database file keeps cross-entity writes transactional (e.g. session +
turn + artifact in one commit). The DB stores **no large payloads**: message

turn + artifact in one commit). The DB stores **no large payloads**: message
content lives in `sessions/`, attachments and tool outputs beyond the limits
of [16-tool-result-limits](16-tool-result-limits.md) live on disk, referenced
by path/hash.

### 1.3 Portable configuration sync

Host Core stores S3 configuration at `configSyncS3/config` in the key-value
store. Credentials and the vault key use existing encrypted secret storage.
`config-sync/s3/<state-id>/base.bin` stores shared and observed baselines;
`pending.bin` and local recovery points are also authenticated encrypted
bundles replaced through temp-file rename. Connection or mode changes create
a fresh state ID. The legacy `configSync` namespace, old credentials and old
files are preserved, not migrated or deleted. Remote immutable objects remain
indefinitely; only the mode-specific history index is capped at 30 revisions.
This does not change the SQLite schema or transcript retention.

### 2.0 Message-owned review snapshots (ADR 0043)

Successful workspace `Write`/`Edit` tool results carry the bounded
`details.review` record described in [03-tools-and-permissions](03-tools-and-permissions.md).
The transcript JSONL is the durable index for the visible card; the previous
bytes and hashes live outside the workspace in
`review-changes/<sessionId>/<snapshotId>/`. The host removes a session's
snapshot directory with `session.delete` and sweeps directories whose session
no longer exists at startup. A snapshot is never inferred from Git, so a later
commit does not remove historical review evidence.

### 2.1 Transcript files (D119)

`sessions/<sessionId>.jsonl` — first line is a session header, then one line
per message; `seq` is implied by line order:

```jsonl
{"type":"session","schema":1,"sessionId":"0b0e…","createdAt":"2026-07-26T09:00:00.000Z"}
{"type":"message","id":"m1","role":"user","createdAt":"…","blocks":[{"type":"text","text":"…"}]}
{"type":"message","id":"m2","role":"tool","toolName":"Write","blocks":[{"type":"tool_call","callId":"c1","args":{},"result":{},"status":"success"}]}
{"type":"message","id":"m3","role":"assistant","createdAt":"…","blocks":[{"type":"thinking","text":"…"},{"type":"text","text":"…"}],"meta":{"usage":{},"modelId":"…"}}
{"type":"compaction","id":"cp1","summary":"…","firstKeptMessageId":"m2","throughMessageId":"m3","throughCoord":3,"tokensBefore":917000,"retainedTail":[…],"providerId":"…","modelId":"…","createdAt":"…"}
```

A message line may carry an optional positive integer `announceOrder` (ADR
0348): the first-announcement coordinate of that row, assigned once by the
owning runtime process and reused by every later event derived from it. Host
transcript rewrites and forks preserve an existing stamp; a writer that
predates the field (or was never seeded) leaves it absent and the host's
append fallback stamps it. It is ordering metadata, not model content, and
needs no SQLite schema change, transcript version bump, or migration. Older
app versions ignore the field. On a mixed line — an unstamped legacy prefix
followed by stamped rows whose allocator was seeded from stored stamps alone
— the stored stamps overlap the legacy physical range. The host never rewrites
them; instead every read derives one in-memory effective coordinate per row
by a single host walk over the physical rows: an unnumbered row is a barrier
at `max(physical index + 1, previous effective + 1)` and resets the stamped
run; a stamped run whose smallest stamp fails to clear the running
coordinate is remapped as a whole: its distinct stamps, taken in
ascending stamp order, chain to `max(stored stamp, previous effective +
1)` (repeated stamps share one coordinate, and large stamps keep their
magnitude), so raw stamp order and ties survive even when the run is
physically inverted, while a run that clears the barrier keeps its stored
stamps verbatim — so a later unnumbered row never jumps ahead of an earlier
stamped run, and pure stamped lines (including completion-order inversions)
keep their existing semantics. Canonical ranks, served `canonicalCoord`,
`throughCoord` stamps, the `session.announceSeed` read, and the append
fallback all use this one effective rule. Writers mint and store in the
same effective currency (seed = largest effective coordinate + 1), so a
seed → append → reopen round derives the same coordinate again and the next
seed is that coordinate + 1 — no double remap across restarts. A compaction
filed before the remap existed carries a raw-stamp `throughCoord`; on read
the host reprojects a `Some` filed coordinate from its `throughMessageId`
anchor when the line overlaps (missing anchor and `None` serve as filed),
on full, bounded, and scoped reads alike. Pure stamped and pure legacy
lines derive the identity and keep their existing semantics. A busy
rebuild's logical boundary rides the same record as the additive
optional `logicalThroughMessageId` / `logicalThroughCoord` /
`logicalThroughPosition`: the host derives both coordinates from the
logical id alone (absent when the id or its row is unknown, never
caller-trusted), the logical scalar reprojects from its id on every
read — full, bounded, scoped, and compaction-source snapshot alike —
without the overlap gating the preserved physical coordinate keeps,
rewrites restamp it against the new records exactly like the physical
pair, and a fork remaps a surviving logical id while dropping both of
its coordinates (or drops the id with the record).
A generation's rows may also carry an optional positive integer
`contextAnchor` (ADR 0352): the stamp of the input that generation
actually consumed — for a child generation, the stamp of the parent
`Task` row (`tool:<parentToolCallId>`). It is set only from the runtime's
request-preparation freeze (`contextInputId` on the envelope), never
inferred at stamp time; user/input rows carry none. Internally the host
derives the served structured `canonicalPosition`
(`(contextAnchor ?? announceOrder, contextAnchor ? announceOrder : 0)`,
lexicographic, physical index as tiebreak) while the legacy scalar
`canonicalCoord` keeps its effective-coordinate meaning above for older
clients; the scalar never overrides a served tuple. History written
before `contextAnchor` existed is never re-attributed: restart recovery
registers only inputs that exist in history (structured evidence →
raw stamp; legacy evidence → the seed frontier `seed − 1`;
effective-only rows register at their effective coordinate), and an
identity with no row stays unresolvable and errors at stamp time rather
than falling back to a frontier. Era evidence is judged over the union
of a fetched page and already-known allocator state, never one partial
page alone: an evidence-free page registers the input provisional
(history-compatibility only — not a runtime pending state), which never
binds a generation and forces one around-window lookup whose successor
rows decide raw vs frontier; live echoes/replays register their raw
stamp immediately and are never downgraded by a later partial restore.
A stamp failure settles the owning turn as an observable error and stops
that exact turn's execution by identity; the failed frame is never
emitted or persisted as if saved (ADR 0352 §10).
Internal system-state rows use role `system`, empty visible content, and optional
`meta.modelSystem = { version: 1, messageJson, beforeMessageId?, afterMessageId? }`.
`messageJson` is validated JSON text of a Pi system message with sections and tool
schema deltas; executable functions are excluded. JSON text preserves section and schema key
order across Rust storage; parsing for validation never reserializes it. Stable row IDs make retries
idempotent. The anchors restore logical model order when a user row was already
persisted before its preceding declaration; a surviving following anchor takes
precedence, then a preceding anchor, then the record's continuation position.
Forks remap surviving anchor IDs. Normal system notices remain visible; internal
model-state rows do not produce transcript bubbles or search text.

Compaction details may include one `systemMessageJson` checkpoint. It replaces old
system updates in the retained tail and is restored before the summary. These
optional metadata fields use the existing JSONL/SQLite index and require no
schema migration. Old sessions remain readable; their first continuation records
a new baseline. Older app versions ignore the metadata and reconstruct their
usual current prompt, so downgrade does not promise the same cache prefix.

`sessions/<sessionId>.inflight.json` — the assistant reply currently
streaming in the session, as one `{ schema, sessionId, turnId, savedAt,
message }` object that host-core replaces atomically (temp + rename) on every
`session.saveInflightMessage` (D299). Electron main sends a checkpoint at most
every 1.5 s while `message_update` events carry visible text, so a quit or
crash mid-reply loses at most the last interval of output instead of the whole
reply. The file is transient: the final row's `session.appendMessage` with the
same id removes it; a `completed`/`error` turn end removes it only when that
id is already indexed (D327); and the boot sweep plus a sidecar-loss turn
end (`recoverInflight`) promote a leftover whose final row never landed —
as `complete` when the turn already completed, otherwise as an `aborted`
assistant message under its turn. It is never appended to, never read by the sidecar, and never
mirrored into SQLite; a late checkpoint for an id that is already indexed is
dropped. Delegate replies are not checkpointed.

`sessions/<sessionId>.revisions.jsonl` — append-only, one line per archived
regenerate branch; the *active* flag lives only in the DB index so switching
revisions never rewrites this file:

```jsonl
{"type":"revision","rootUserId":"u1","revisionIndex":1,"createdAt":"…","messages":[…message records…],"turns":{"<messageId>":"<turnId>"}}
{"type":"revision_live","rootUserId":"u2","revisionIndex":2,"createdAt":"…"}
```

A branch is the transcript suffix rooted at its user turn, so a branch that is
**still live** is byte-identical to content the transcript already stores. That
branch gets a `revision_live` line: identity only, no `messages` payload, with
the reader resolving the branch against the transcript. Storing the suffix
instead is what made this file grow quadratically — a measured session wrote
107 MB to hold 16 MB of unique content, because every finished turn rewrote a
tail that had grown since the turn before. `revision` stays the line for a
branch that has **left** the transcript, and it is the only line kind a legacy
file contains.

A reference line is constant-sized (99 bytes for a UUID family in a measured
session) and does not grow with the branch it names. It deliberately omits the
`turns` map a stored branch carries: that map exists for messages a restore has
to re-attach after they left the index, and a live branch's messages *are* the
session's index rows, so a restore reads their turns from the index. A copy here
would put one entry per branch message on every finished turn — measured at 197
bytes on the first turn and 1943 by the fortieth, which is the same quadratic
growth this line kind exists to remove.

Rules:

- `blocks` is the canonical block vocabulary (§4.7) — not the UiMessage
  projection. `meta` is the parsed metadata object (usage / modelId /
  providerId / status / error / revision fields).
- Timestamps in files are RFC3339 wire spellings (readability); the DB index
  keeps integer ms.
- Readers skip unknown `type` lines and a torn trailing line: new line kinds
  need no migration, and a crash mid-append cannot poison the file. This
  tolerance is exactly why transcript schema v2 (§2.1 below) requires the
  database schema-28 gate: a pre-gate build would skip
  `child_ref` lines and silently drop delegated rows on any rewrite.
- A `revision_live` line is meaningful only while its branch is the live
  transcript suffix. Three writers keep that true: `archive_live_branch`
  (revision switch) and `archive_discarded_regenerate_branch` (regenerate,
  edit) each write the full `revision` line *before* the rewrite that stops
  holding the branch, and `archive_dropped_live_branches` — reached through
  every host transcript rewrite (`rewrite_transcript`, and therefore
  `replace_messages` / `delete_messages` / `truncate_from` / revision paths) —
  does the same when a rewrite deletes the root turn itself (message delete by
  id, smart Stop). A branch that is no longer live
  therefore always ends with a stored payload, and a reader only ever resolves
  a reference for the branch that is live right now. A new path that drops a
  branch from the transcript without archiving it first would strand that
  branch's reference line.
- `compaction` is a model-context checkpoint, not a message — but it is
  rendered, as a divider row rather than a chat bubble (D203). Readers return
  every message unchanged and separately return **every** still-valid
  checkpoint, oldest first; the newest is the active one and the whole chain is
  what the transcript draws its rows from, so a checkpoint outlives the
  compaction that produced it. A record whose `throughMessageId` anchor no
  longer exists is dropped, per record, on read and on fork.
  A row-dropping rewrite (scoped turn/after delete, revision switch)
  additionally retires every checkpoint whose payload coverage reaches
  a dropped row: coverage is the last row, in preimage order, named by
  the record's physical/logical through, first-kept, or source anchors,
  and once one record falls every later record falls with it, because
  each embeds the active tail. No native field proves a payload starts
  after the dropped range, so coverage reaching it is the conservative
  retirement rule; records ending before the first dropped row are
  provably unaffected and survive. Retirement is decided on the
  original chain before resolution against the kept rows, so a record
  resolution would drop on its own still poisons every later record.
  The splice fast path applies the same rule by omitting the retired
  records' lines from the staged owner (survivor lines, stamps, and
  child packs stay byte-identical), and every rewrite funnel —
  locked, off-lock prepared, and revision — applies it before
  republishing. Tail deletion refuses a checkpoint whose physical,
  logical, first-kept, or source anchor reaches into the discarded
  tail. This decides on anchors only, never on payload text. A
  source-bearing append verifies its proof and files under the
  session write lock as one atomic unit, so an off-lock delete
  publish cannot land between proof and append. The guarantee covers
  records committed before the delete, and under ADR 0365 it now also
  covers appends after the delete: every new append carries its
  capture-time `source` (a source-less append is refused `CONFLICT`
  and writes nothing), so a checkpoint generated from pre-delete
  content cannot file against the post-delete line — its recomputed
  prefix digest no longer matches and the append is refused. No
  lifecycle guess replaces the certificate.
  `throughMessageId` is the durable transcript boundary. The host stamps an
  coordinate under the one rule above (the through row's effective
  coordinate: its per-run remapped stamp when >0, else its barrier
  coordinate, first occurrence), recomputes it at rewrite persistence
  sites against the new records, and reprojects a filed `Some` coordinate
  from the `throughMessageId` anchor on read when the line overlaps (see
  above). It is placement metadata only — absence (legacy records) means
  anchor placement; `throughMessageId`/`firstKeptMessageId`, digest/proof and
  replay semantics are unchanged. For a source-bearing busy record the
  bounded-window divider *selection* likewise follows the logical row
  (the page that should show the divider is judged against the frozen
  cut), while coverage and source resolution stay on the physical
  boundary; a filed source-less record is isolated (ADR 0365) and places
  no divider at all, logical id or not — only a validated record's
  boundary selects. A single i64 may tie-collide with an
  equal stamped coordinate; ties break by transcript position.
  `firstKeptMessageId` and `retainedTail` reproduce the summary + applicable
  context after restart. `retainedTail` holds at most the latest user message
  for an active turn; a completed-turn checkpoint has an empty tail. The
  `details.retainedTailMode` value (`active_turn` or `completed_turn`) preserves
  that boundary, while legacy records are normalized to their latest user
  message. When the bound model requires DeepSeek-style reasoning replay,
  `details.retainedReasoning` may hold a bounded list of prior thinking turns
  (text + thinking only) so post-compaction Completions requests can echo
  usable reasoning without restoring tool-call pairs (ADR 0256 / #296). If the active message crossed the retention limit it is stored in
  marked, truncated form; the original message lines stay complete and
  authoritative for UI/diagnostics. An automatic compaction failure may store
  `details.fallback = "retained_tail"` and a short recovery summary instead of
  an LLM-generated summary; the complete transcript remains authoritative and
  the fallback tail is only a model-context recovery view. `details` also
  carries the checkpoint generation and the compaction family, both opaque to
  the host. Every checkpoint family may additionally carry
  `details.contextUsage`, an optional
  `{version: 1, beforeTokens, afterTokens, measurement: "estimate"}` estimate of
  the request input the checkpoint replaced and the one it installed. Both
  numbers come from the runtime's own context-budget estimator, including the
  system prompt and tool definitions; they are never provider-billed usage,
  cache totals, or message counts. Older records carry none, a missing or
  malformed value reads as absent rather than zero, and the host stores it as
  opaque detail with no record-schema version or migration.
  A context rebuild (**D671**, ADR 0344) appends a checkpoint of the same
  shape whose `details` carry `strategy: "task_flow"`, the
  `retainedTailShape: "task_flow_v1"` marker beside the `retainedTail` that
  replays the projection, the `taskFlow` projection counts (`version: 1`
  plus numbers only, never conversation text; runtime §5.1a), and
  `rebuildMode: "hybrid"` recording the single projection a new manual
  rebuild installed. A historical rebuild record instead carries
  `details.rebuildMode` `"task_flow"` or `"message_flow"` naming which
  projection produced its tail; `task_flow` is the default and the reading
  for a legacy record that carries none, and `summary` / `fresh_window` /
  `context_restore` records never carry it (the §5.1c handoff install
  continues to record `"message_flow"`). That historical decoding is
  unchanged. The shape marker
  makes a restore replay the whole projected tail verbatim instead of narrowing
  it to a recent user-message window, and a receipt count there covers only the
  projection's own generated labels — original user and assistant messages are
  stored unshortened. The tail ends with one fixed runtime boundary notice,
  persisted in that same `retainedTail` field and replayed with it. A rebuild reads from the most recent
  **actual compaction** checkpoint — `summary`, `fresh_window`, or
  retained-tail fallback — carried forward as its summary/window, plus the raw
  transcript rows after that boundary; with no actual compaction it reads the
  full raw transcript. Earlier
  summaries stay stored and readable but never feed a later rebuild, and earlier
  `task_flow` / `context_restore` records are never a source, so a rebuild after
  a compaction cannot resurrect raw rows from before that boundary.
  Persisted assistant messages may carry the additive optional per-message
  `responseFinality` (`"non_final" | "final"`; runtime §5.1a), stored in the
  transcript message metadata, omitted from the wire when absent, and
  round-tripping through append, restore, fork, and revision; an unknown
  stored value reads as absent, and absence keeps the legacy prefix digest.
  A newly persisted assistant message starts `"non_final"` and is promoted
  to `"final"` only at the runtime's terminal boundary, for the trailing
  positively settled answer (complete, non-empty, error-free, normal
  provider stop, no later tool activity), after the
  automatic-continuation decisions for that execution have settled — never
  at `message_end`, a bare status-complete/turn-completion signal, or a bare
  end. Promotion is metadata-only (every other field byte-identical); the
  two explicit states digest differently by design. In a native SDK session
  the same values are carried append-only rather than by rewriting the row:
  the appended message itself carries the canonical `non_final`, promotion
  appends a `pi-desktop/response-finality` seal on the active branch, and
  read projections overlay the seal over the birth stamp; legacy native
  rows carry neither stamp nor seal and stay absent. A message with no such field is legacy/unmarked: absence is neither
  `"final"` nor `"non_final"`, no row is retroactively marked final on
  restart or replay, and the rebuild cut for such a history uses the
  conservative structural fallback with actual error/abort/length evidence
  (runtime §5.1a).
  A `context_restore` checkpoint (**D672**, ADR 0344) is the inverse of the one
  active context rebuild: its `details` carry `strategy: "context_restore"`,
  the `undoOf` id of the single rebuild it inverts as its only identity
  metadata, and the replayable tail that restores the latest actual compaction
  prefix plus every raw row after it (or the raw transcript when no actual
  compaction exists). It records no `rebuildMode`; which projection the
  inverted rebuild used is read from that rebuild's own
  `details.rebuildMode` (`"hybrid"` for a new manual rebuild). It
  names no older task-flow checkpoint as a restore target. The
  record is appended like any checkpoint; no transcript row, checkpoint, or
  earlier compaction is deleted or rewritten. Readers still return every
  durable checkpoint oldest-first, so all appended records remain chain
  history, but the renderer treats that history as storage rather than a
  user-visible undo stack: it selects at most the one active rebuild, draws no
  rebuild row for the inverse, and excludes `context_restore` from the ordinary
  compaction count. Every detail is opaque to the host, so no record schema
  version or migration follows.
- A checkpoint appended with a captured source is a **proven** record: its
  additive `source` object carries the durable boundary (`throughMessageId`),
  the Host digest of the logical message prefix through that boundary
  (`prefixDigest`), and the checkpoint in force there when the line was read
  (`baseCheckpointId`, null when none). The Host writes it only while that
  prefix and that checkpoint in force still match; new messages after the
  boundary do not invalidate the source. A proven record is served only while
  its recomputed prefix digest still matches, so a covered-prefix mutation
  makes it stale: it is omitted from the active checkpoint instead of being
  restored or drawn as current. Records written before this contract carry no
  `source`; under ADR 0365 they are isolated — never served in any role,
  together with every record based on them — because nothing recorded the
  content they covered, so they cannot be verified or re-proven. Their filed
  lines are not erased or migrated on open or upgrade, and the full raw
  messages remain served. `source` is
  additive on the checkpoint line, so no record-schema version or migration
  follows.
- Writers append with flush + fsync (message durability ≈ WAL
  `synchronous=NORMAL`); full transcript rewrites (regenerate/edit, revision
  switch, import) go through a sibling temp file + atomic rename. A normal
  context checkpoint is one appended line and never rewrites visible messages.
  A rewrite carries forward every checkpoint that is still valid against the
  rewritten messages, not just the newest one.
- Ordering: the file is written **before** the DB index transaction. A crash
  between the two costs one derived index row — never content — and the next
  full rewrite self-heals; transcript reads dedupe repeated message ids
  keep-last.
- Transcript files are user data: removed only when their session is deleted,
  never by an age or orphan sweep (unlike `scratch/`).

#### Delegated histories: compact references and the owner payload pack (ADR session-storage-delegated-histories)

> Decision record: [ADR session-storage-delegated-histories](/adr/session-storage-delegated-histories).
> Requires database schema 28 (§7), which gates older builds off schema-v2
> files at open. A session with no child rows has no pack file.

A child row is a message whose `meta.parentToolCallId` is present and
non-empty — the same rule the layout probe uses today. In transcript
schema v2 the owner file `sessions/<id>.jsonl` (header `schema:2`) keeps
parent message lines and compaction lines inline, and each child line is
replaced at its exact physical position by a compact reference:

```jsonl
{"type":"child_ref","v":1,"gen":<u64>,"pay":"<sha256hex>","off":<u64>,"len":<u64>,"id":"<msg id>","role":"tool","toolName":"Read","isError":false,"parentToolCallId":"<call id>","delegationId":"<opt>","resume":"<opt>","toolArgs":<read tools only>,"hasContent":true,"hasThinking":false,"readResultLineCount":<read tools only>,"announceOrder":<opt>,"contextAnchor":<opt>,"createdAt":"…","meta":{…}}
```

The reference carries identity and ancestry/Task metadata plus the shell
facts computed once at write time (`hasContent`/`hasThinking`, read-tool
`toolArgs`/`readResultLineCount`, original `meta`) — no content blocks.
Full child bodies live in append-only, owner-scoped pack generations
`sessions/<id>.children.gen<N>.pack`; a frame at `[off, off+len)` in
generation `gen` is the exact bytes of the legacy
`{"type":"message",…}` line, addressed solely by owner references.
Appends go to the current generation. Publication order is mandatory:
append frame, fsync pack, append reference, fsync owner. A crash between
the steps leaves unreachable orphan pack bytes, never a dangling
reference; an incomplete final reference line is a torn tail, truncated
before the next append and dropped at migration. Migration and rewrites
build a fresh generation (temp, fsync), repack every live frame into it,
rename pack before owner, then delete superseded generations, so obsolete
frames are reclaimed by construction and owner references never point at
an unpublished or deleted generation. `session.delete` removes every
generation with the owner file; copy and data-relocation paths must carry
them alongside the owner file.

Reads select before they resolve. The derived layout treats a reference
line like a message line for offsets, parent pool, announce/anchor facts,
and Task-call index, and records the frame locator per child row; a
pre-v2 layout cache is discarded. Identity-only probes read the reference
Full, windowed, scoped, and index reads resolve only the child frames
they retained, verify each resolved frame's SHA-256 and id against its
reference, and fail closed (error, never a partial transcript served as
complete) on a missing/short pack, hash or id mismatch, unparseable
complete) on a missing/short pack, hash or id mismatch, unparseable
frame, unknown reference version, or header `schema` > 2. The exceptions
are the bounded latest-`main` `projectChildFacts` display read
below, which may omit a packed child row before pack deserialization
from the hint its ref carries — but only after verifying that row's
frame (SHA-256 + id + hint bind) against the same ref on that read; every retained
row on that same read is resolved and verified as above — and the
`delegationRuns` opt-in read of "Opt-in delegation run records" below,
which does not open child bodies at all and therefore defers body-only
pack corruption to the canonical/detail/child access that does (invalid
records themselves still fail that read closed). A further narrow
exception is the scoped-splice retained proof in the §5 delete row
below: an ordinary explicit `turn`/`after` splice may reuse an
aggregate proof over the ordered retained refs (also persisted as
a versioned, self-checked schema-2 sidecar holding only the
session id, the pack generation stamps, its digests, and an
unkeyed checksum over them — no owner stamp, no paths — so the
hit can survive a restart, including across owner-only appends
such as repeated `appendCompaction` checkpoint writes, under the
same pack-stamp plus packed-digest fences) instead of re-reading
unrelated retained frames, so body-only corruption of such
a frame (length, reference, and pack stamp preserved) is detected at
its next true read rather than at splice time; pack/reference
(identity or metadata)/column drift still misses to the strict
per-frame verification before any mutation, and the splice's own
full owner+packs+snapshot operation stamp still fences the
operation itself. Schema-1 sidecars are never migrated or seeded
into schema 2 — any non-2 schema is a plain miss and the strict
path runs until the next durable publication — the locked splice
commit after its rename succeeds, or the locked rewrite funnel —
rewrites the sidecar; off-lock preparation plants in memory only
and never publishes, so a preparation whose commit never lands
leaves no sidecar behind. The sidecar is read only through a
bounded regular-file read: a symlink final component, a
non-regular path, an oversize or non-UTF-8 file, and growth past
the bound during the read are plain misses, and source stamps
likewise require regular files.
**Scoped-delete intent and connection-local certificate (ordinary
`turn`/`after` only).** An ordinary explicit `turn`/`after` scoped
delete publishes the transcript file before its index transaction
(§5); without a journal, death between the rename and the commit
would strand stale index rows behind a file that no longer contains
them. For these paths, the host writes one transient, bounded,
self-checked intent file `sessions/<sessionId>.scoped-delete-intent.json`
(schema 2) inside the session write lock, before the transcript
publish. The intent is small and constant-sized in its sequence
evidence: the pre/post source stamps (owner, every pack generation,
snapshot sidecar), ordered-identity digests and counts for the
pre/post physical sequences (never a whole survivor id list), the
exact scoped discarded ids with their pre-delete positions, and the
exact retired regenerate roots. It is durable before anything is
published — temp file `sync_all`, rename, and directory sync (a
checked directory sync on Unix for the intent, pack, and owner
publishes alike; on Windows a synced temp file, a successful
same-volume rename, and a best-effort namespace sync — see platform
scope below). An over-bound payload returns an error before publish,
never a silent fallback publish without crash coverage. It is a
one-operation crash journal, not a new per-message history authority
and not a permanent mirror: no ordinary read serves message facts
from it, it carries no content, and the transcript file remains the
authority. The intent is unlinked only after the index transaction
has committed durably under a scoped `synchronous=FULL` commit on
that transaction itself (the prior synchronous mode is restored
exactly on every exit path, including rollback and failed COMMIT,
which rolls back before the connection is reused). No global WAL
checkpoint runs here: a plain `NORMAL` commit is not that barrier,
and a checkpoint would wait on every reader and truncate the WAL
for every session. If that finish fails after the
commit landed, the session stays fenced in-process with its pending
evidence retained (below) and the next entrypoint retries the
idempotent replay. A normal complete delete leaves no intent
behind; leftover intent temps are cleaned at open, and session
deletion removes the intent and its temps with the session files.

Recovery runs at the end of `Database::open`, after boot and
collaboration maintenance and before any inflight-message recovery
can read an index the published transcript has moved past (§3). A
session whose replay fails at open is fenced, not guessed at. Intent
discovery happens once at open (the one directory scan); thereafter
this connection tracks pending intents locally, targeted entrypoints
check their session's exact intent path, and catalog readers exact-
path-check only the candidate sessions their own query returned —
no operation rescans the sessions directory. No entrypoint in that
set serves or mutates on the basis of a stale index while an intent
is pending or a session is fenced: every direct entrypoint —
history and indexed reads and search (including legacy search and
search-context), appends, further deletes, revision/history writes,
and inflight recovery — completes recovery for its scope first or
fails closed for that session, never serving its stale index.
Catalog-wide readers localize instead of failing wholesale: they
recover tracked sessions and serve unrelated sessions normally.
Search (`search.sessions`, legacy search) excludes any
still-unresolved session from results; `session.list` keeps it
listed — discoverable and whole-session-deletable — with its
actual last committed `last_seq`-derived `messageCount` (never
fabricated: its id, title, model, and timestamps are
`sessions`-row facts, not transcript-derived, and the summary
carries no message content). Replay recomputes the ordered-identity digests and counts
of the live file and stored sequences (full sequence, or exact
prefix where an identical newer-append suffix follows on both sides)
and compares them, with the source stamps, to the intent: exact pre
in the DB with exact post in the file applies by id only; exact post
on both sides is already-applied; exact pre on both sides never
published and clears only; anything else — including a stamp
mismatch no newer-append suffix excuses — takes the strict reseat
against the live file, carrying survivor turn ownership and
retiring the intent's roots in the same transaction. Every by-id
branch (apply and already-applied alike) first proves the intent
structurally — discarded ids disjoint from the live file, discarded
positions matching the DB pre-sequence, the pre-sequence
reconstructed from the live post prefix digesting to the stored pre
digest — and verifies every survivor's stored columns against the
live file; verification and write run under one `BEGIN IMMEDIATE`
transaction that re-reads the DB sequence, stamp, and survivors
inside the write lock. Only retired roots absent from the live file
retire, on the by-id and reseat branches alike (a root the file
still contains belongs to a revived family), and the reseat branch
re-reads its preimage fresh so work appended after classification
is preserved. Applying by id
never deletes by sequence range, resequences survivors to live-file
order with seq-only updates (their `mid`, `turn_id`, `streaming`, and
`text` untouched), deletes retired roots, and resets `last_seq`;
newer rows appended after the crash keep their identity on either
path. Corrupt, wrong-schema, self-check-failing, or
session-mismatched content, and a live transcript with no session
row, fence fail-closed; an intent-only orphan whose transcript is
also gone clears with session removal. Within the process, pending
evidence (including the retired roots) is retained in memory, so an
intent missing from disk still leads to safe repair or fail-closed
fencing rather than a guess. The one exception is a provably
unpublished stale attempt (splice `Stale` before any intent write or
rename): it undoes only its own pending-evidence install, restoring
a prior payload-less tracked mark and leaving foreign evidence
untouched, and it never undoes anything after a possible swap.
Across a restart that memory is gone: a corrupt on-disk intent
fences fail-closed, and an absent one leaves no journal to replay,
so repair falls to the strict validation/reseat paths instead of
intent replay — an explicit restart limitation, not hidden coverage.
A stale plan is never applied to drifted state, and newer data is
never erased to fit the plan.

The companion certificate is connection-local and never persisted:
at most 64 entries, keyed by session, where eviction only loses the
fast path. It is planted only after independent strict validation
and a successful committed known-local transition. The certificate
decision binds one counter sample — `total_changes()`,
`PRAGMA data_version`, `PRAGMA schema_version` — before the
row/status decision, and the committing transaction revalidates
that exact sample under `BEGIN IMMEDIATE`, so a write landing
between validation and commit misses into strict repair instead of
being certified. The expected post-transaction counters are
captured inside that transaction, and the expected source stamp is
the one returned from the known publish under the session write
lock, compared at planting rather than rebased onto a stamp
re-read outside that publish. The settled counters are sampled
inseparably with the committing transaction's successful COMMIT —
immediately after COMMIT returns, before any hook or other work —
so the commit's own deferred FTS flush is already included and no
guessed tolerance bound is needed; the sample is admitted only
when `data_version`/`schema_version` are unchanged between the
in-transaction sample and COMMIT, and planting requires exact
equality with the settled counters (any same-connection or
external write in the window refuses the plant). It carries that full source-stamp encoding
(owner, every pack generation, snapshot sidecar) plus those
constant counters only. It holds no ordered id list and no
per-message shadow state, and it is not a body digest. It is valid
only while the stamp and every counter still equal the planted
values; missing, stale, unreadable, or post-restart state takes
the strict validation unchanged. The counters are deliberately
global and conservative: movement the delete did not make,
including on other sessions or a direct FTS shadow write
(`total_changes()` counts shadow writes), invalidates rather than
trusts — a miss runs strict validation for this session only,
never a global FTS scan or rebuild (§4.8). A healthy valid
certificate lets the next ordinary scoped delete skip the survivor
text scans — no reseat on that path. The certificate inherits the
source-stamp collision and body-proof policy unchanged: stamp
equality is the planting fence, not byte proof, and body-only
corruption at the same length and stamp is still detected at the
next true read, exactly as under the retained proof above — a
valid certificate grants nothing beyond the survivor columns
strict validation proved at plant time.

Platform scope, coverage, and compatibility are explicit and
narrow. On Unix the checked directory syncs make the intent, pack,
and owner publishes power-loss durable before the index commit. On
Windows the intent is still written — synced temp file, successful
same-volume rename, best-effort namespace sync — so recovery covers
process/app crash while the OS keeps running, the same app-crash
contract the WAL `NORMAL` commit mode provides; Windows carries no
power-loss namespace guarantee, and no unverified native
directory-flush claim (and no refusal) is made for it. Coverage is
ordinary `turn`/`after`: revision-only nonempty variant deletions
are not fully journaled; the locked tail publishes are journaled
on every branch — splice, packed-child funnel, and the plain
`set_len` truncation, which writes its intent before touching the
file (an intent-write failure refuses before truncation; a
truncate failure fences and retains the intent for replay) — so
no blanket exclusion
or blanket coverage is claimed for tail/revision publishes beyond
that scope, and no other write path is made transactional by this
mechanism. There is no public-protocol change and no schema or
`PRAGMA user_version` change, so nothing here is downgrade-blocking
by schema: an older binary ignores the intent sibling file and does
not replay it. That is a compatibility limitation, not safety — an
interrupted intent is recovered by a current-version run before
downgrade, or the stale index it guards survives until a recovering
build runs again. A delete that completed normally left no intent,
so this limitation applies only to the interrupted window.

**Revision-publication intent (`session.activateRevision` / `session.truncateFrom`, ADR 0366).**
The same intent primitive also journals the two revision publications that
previously published with no intent: a revision switch republishes
`prefix + branch` over the live file, and a truncate republishes the kept
prefix after archiving the discarded tail. For both, the bounded,
self-checked intent is durable inside the session write lock before the
transcript publish — temp file `sync_all`, rename, and a checked directory
sync where the platform supports one (Unix; on Windows a synced temp file,
a successful same-volume rename, and a best-effort namespace sync, so
coverage is process/app crash while the OS keeps running and carries **no**
power-loss namespace guarantee — the same truthful platform scope as the
scoped-delete intent above) — and it is unlinked only after the index
transaction commits durably under a scoped `synchronous=FULL` commit on
that transaction itself, with the prior synchronous mode restored exactly
on every exit path; no global WAL checkpoint runs. For a revision
switch that scoped `FULL` commit covers **both** activation reseat
branches — the verified suffix-only reseat and the full reseat
alike; the intent is unlinked only after whichever branch the
switch's transaction took has committed under it. The extension
records its own operation evidence beside the deletion fields of the
existing schema-2 journal rather than stretching the deletion
algebra (`post` as a discarded subset of `pre`): a switch or
truncate-to-prefix can reintroduce archived ids and can share the
pre sequence's ids, count, and metadata while naming a different
live branch, so the intent binds the exact target (the family root
and target variant for a switch, the cut identity for a truncate),
the pre/post source stamps, and content chains over the **full**
`MessageRecord` serialization (blocks, meta, announce order, context
anchor, revision stamps — not the projected index columns) plus
**separate** pre/post compaction chains, alongside the
ordered-identity digests and counts. The pre chain is over the
effective live records (deduped, snapshot-overlaid) as reads present
them. Minted family row ids are minted once at plan time and reused
verbatim on replay; with identical pre/post id sequences the
touched family's post row tuples are part of the DB-side proof.
Known target `turn_id` links are retained exactly on the forward,
already-applied, and replay paths (a live row's own link is never
overridden by archived evidence); unknown or partial archived
ownership stays unknown exactly as in the baseline — a legitimately
incomplete mapping is not by itself ambiguity and is not rejected
automatically. Known links are never silently reseated to null on
replay merely because the mapping cannot be re-derived from the
post-publish payload alone, and a conflicting known link fences
instead of being overwritten. Each operation keeps only its own
baseline guards, unchanged and before any effect:
`session.truncateFrom` refuses unknown session/target (`NOT_FOUND`)
and a protected collaboration row (`PERMISSION_DENIED`) only when
the **first discarded** message carries a `session_message` — later
discarded rows are not guarded today — and it settles a leftover
running turn by abort, never a running-turn refusal;
`session.activateRevision` has no scoped-discard guard today (no
protected-row or running-turn refusal is claimed for it) and keeps
only its baseline unknown-revision/missing-payload refusals.
Checkpoint provenance is unchanged (a checkpoint survives only while
its boundary remains and its source still validates; recovery
invents no source, ADR 0365). Pre-publication effects are explicit:
for a switch, the baseline refreshes or mints the live family and
every other dropped family before the publish (a mint is a new
variant — active for the live family, flipping its siblings
inactive); for a truncate, the baseline settles the leftover running
turn `aborted`, refreshes or mints the discarded tail's regenerate
root inactive, and stores other dropped families — none of it may
leak past an unpublished outcome: the never-published replay (exact
pre on both sides) clears only, and the old state shows no
half-switched revision list, active selection, pager stamp, or
settled turn state. The settled ordering achieves this by
construction: archive branches are planned in full (`Refresh` or
`Mint`, with their turns, target family's branch first) and bound
into the intent, but written only after the rename has landed — a
pre-publish refresh append could overwrite the last-record-wins
revision line the old served state reads — then checked-synced, all
before the commit; the append is append-once (a retry whose latest
matching revision line already carries the verified record writes
nothing, so repeated replay — including after a DB abort — never
grows the revisions file). Oversize archive payloads and turn maps
do not ride inside the bounded journal: they are staged before the
intent into one immutable content-addressed blob
(`<session>.pubstage-<whole-file-sha256>.bin`, synced temp + rename
+ checked directory sync where supported), and the journal carries
only per-segment `StageRef`s (digest/offset/length, never a path).
A staging failure refuses pre-publication with the old state fully
usable and no pending mark taken; the exact journal bounds are
rechecked before the pending mark and a refusal there removes the
just-staged blob. The existing journal owns the blob's lifecycle —
it is not a parallel log. Clearing the intent propagates its
checked directory sync (a `NotFound` retry re-syncs), and
finish/replay remove the referenced blob only after that barrier;
session deletion clears first and, on failure, retains the journal
and blobs for recovery with pending/fence evidence kept. Orphan
blobs from a pre-intent staging crash/sync failure or an
interrupted post-clear removal are reclaimed in the one grouped
open-time pass over all sessions by exact owned filename only
(normal reads never enumerate the sessions directory — a clean
no-intent read pays one exact-path journal probe and nothing
more, however many unrelated sessions' blobs sit beside it;
same-process exceptional returns retry through tracked replay
and remove only the exact blob the journal named), under a
non-blocking session try-lock (the publisher holds the same lock
across staging), keeping the union of disk-journal and
pending-evidence references; unreadable/unknown/fenced sessions
and lock contention preserve every blob for a later retry, so
reclaim is eventual, never a synchronous cleanup guarantee.
Staging and loading stream in bounded chunks (whole-file and
per-segment hashes as bytes flow, payload sizes counted without
materializing them, claimed ranges checked against the actual
file length before any segment read), with no new size cap and
no whole-blob copies; the exact segment bytes and parsed records
retained for verified replay are the data being applied, not
extra copies.
Replay verifies all stage evidence (whole-file and segment
digests, parsed records bound to branch headers, well-formed turn
map) before any logical write, then reseats only from the exact
verified snapshot, rechecked byte-for-byte in-transaction. Archive
DB changes, the deferred abort, the reseat, and the active flip
then ride the one scoped
`synchronous=FULL` transaction, with the synced archive files in
place before that commit and the intent unlinked only after it.
Both operations drive the common publish-and-commit funnel; a
pre-publication failure leaves no archive or abort effect at all.
Replay classification is forward-if-published, old-if-not: exact post
in the file with exact pre in the DB applies forward; exact post on both
sides is already-applied; exact pre on both sides never published and
clears only; anything else — including equal ids/counts/metadata that
leave the target branch ambiguous, a missing or corrupt target branch,
a stamp mismatch no newer-append suffix excuses, or drifted state —
fences the session fail-closed, never guesses a branch, never
applies a stale plan, and takes **no fallback blind reseat** against
the live file on missing evidence (the strict-repair fallback
ordinary deletes use would bake a guessed branch into the index).
The loader likewise fences an unsupported sibling publication intent
fail-closed rather than ignoring it; only a genuinely absent intent
is none. Newer-append suffixes on both sides survive replay
unchanged, and child packs, the snapshot sidecar, and retained
frames keep their existing ownership and validity rules (a packed or
overlaid `Task` row is never proven safe by layout agreement alone).
While such an intent is pending or its session is fenced — including a
same-process failure after the publish whose finish step fails, where
the pending evidence is retained in memory — the established entrypoint
set (history and indexed reads and search including legacy search and
search-context, appends, further deletes, revision/history writes —
explicitly including `list_message_revisions` and
`session_context_state`, gated with the same same-process recovery
check — and inflight recovery) completes recovery for its session
first or fails closed
for that session, never serving or mutating on the stale index.
The gate sits at the broad sibling surfaces: `append_compaction`
gates first, before validation reads, pack migration, and the
session write lock; scoped and runtime readers gate both at
off-lock capture and again at serve time, discarding a
pre-recovery snapshot rather than serving it; auto-title, handoff,
compaction-source capture, fork, replace/rewrite mutations,
inflight save, and delete options recover their session first —
all through the one recovery primitive;
catalog-wide readers localize to the affected session. Replay runs last
inside `Database::open` (after boot and collaboration maintenance, before
inflight recovery) and is idempotent across repeated reopens. There is
no DB schema change, no `PRAGMA user_version` change, and no public RPC
change (protocol stays v11; shapes unchanged). The settled
representation keeps schema 2 and `deny_unknown_fields` and adds one
additive sibling, `operation: Option<PublicationPlan>` (serde
default, skipped when `None`): old schema-2 delete intents without
it load as `None` and replay identically, the self-check domain
separates delete from publication kinds, and an older binary cannot
load a publication intent at all — its loader rejects the unknown
being ignored, deleted, or served stale. The plan binds pre/post
content chains over the full `MessageRecord` serialization and
separate pre/post compaction chains, pre/post id digests, the
effective pre basis (deduped, snapshot-overlaid), the explicit
known-only turn map (DB rows win, unknown absent), the archived
branches in full (`Refresh`/`Mint` with turns, target first),
post- and pre-publication family row plans with stable minted row
ids and post tuple proof, the abort turn id, retire roots, and the
touched root. The journal form stays within its 16 MiB bound
(checked before the pending mark); oversize archive/turn payloads
ride in the stage blob instead, so no history gains a new size
refusal. Missing pending evidence for a plan
fences; there is no blind delete-style reseat for publications.
The durable turn map is scoped to post-publication record ids
only; replay merges the current DB snapshot in-transaction, so
suffix ownership survives without journaling the whole session.
The operation owns the pending-evidence slot before anything
publishes: a foreign slot refuses pre-publication, and the
post-publication archive/abort steps act only on that owned
evidence, refusing with the journal retained if it changed. For
activation, the live branch's own variant is the valid stamped
row, else — for unstamped legacy roots — the unique DB-active
row; a stamp naming no row is a not-yet-indexed variant the plan
mints, not an existing variant to serve live.
Ordinary `turn`/`after` deletes keep their existing replay, splice,
proof, and certificate behavior unchanged. Both entrypoints drive
the common publish-and-commit funnel and replay dispatches on the
presence of a plan. The focused host-core publication durability
suite (36 tests) passes with the retained regression suites recorded
in the delivery report; full validation and real smoke run
independently and are not claimed here. Explicit evidence gaps (no
dedicated crash tests yet): child-pack activation crash,
corrupt/missing target recovery beyond the missing-target refusal,
truncate newer-append suffix shapes, compaction-chain tamper, and
other-family drop replay (ADR 0366,
E2E-HISTORY-revision-publication-recovery).
The torn-trailing-line tolerance above applies to v1 inline files and to
an incomplete final reference line only; a corrupt mid-file reference
always errors. Delegation runs resolve from layout facts alone: one
connected component of Task calls (resume aliases joined) keys one
logical child session by its stable root delegation id under the owner's
stable session id. Delegated rows are not an independent session — no
session row, no separate file, no session-list entry — and a
user-continued settled leaf remains a continuation of the same chain in
the same owner file.
**Pre-pack planning for the bounded latest-`main` facts read.** The
`projectChildFacts` display projection (06-host-rpc-protocol §4,
`session.get`) plans omissions *before* pack deserialization on its
eligible path only (literal `true`, `historyScope` `{ kind: "main" }`,
positive `messageLimit`, no `messageBefore`/`messageAround`/
`announceOrder`, not canonical). One shared `child_facts` policy derives
both from records materialized for the page (legacy path) and from
packed rows the plan omits, folding them together in page order so
winner selection (`firstAgentName`, `latestUsage`) and the
`childRunFacts` shape are identical on both paths.

New `child_ref` lines carry a compact, optional facts hint
(`childFactsHint`, additive at the same ref version 1 — older readers
ignore it, older records without it deserialize to no hint and
materialize normally). `build_ref` derives it once, at pack time, from
the full record through the same `record_to_ui` conversion the legacy
fold uses, and stamps it only for rows whose shape the hint can prove
exactly: the ordinary omissible child shapes (assistant text/thinking,
ordinary named `tool`, `user` steering) at single-block categories (at
most one thinking block, and at most one text block ahead of the
content-defining block; a non-`tool` row carrying a `tool_call` block
never hints), excluding delegation-start/`structured delegation` rows
and rows with oversized retained values (agent name > 128 chars, or
usage accounting > 16 keys, a key > 64 chars, or a serialized value
> 256 bytes). The hint carries only the primitives the fact rules are
pure functions of — role, first agent name, uncapped has-content /
has-thinking verdicts, uncapped content/thinking lengths (chars),
error presence, and the valid-usage value when the row is a valid child
assistant — plus the ref's own identity fields (id, parent call,
nested-parent lineage). There is no process-global or persisted cache:
the hint is durable evidence on the ref line, survives restart, and
rows written before it existed simply carry none.

When a hinted frame is stamped, the frame itself carries an extra
top-level `childFactsHintBind` field placed ahead of the body: a
SHA-256 (existing frame integrity tooling, no new crypto) over a
domain-separated, length-prefixed canonical encoding of the frame id,
the ref's parent call, its nested-parent presence and value (so absent
and empty-string lineage differ), and the canonical hint. Because the
bind lives inside the frame bytes, the ref's existing `pay` covers it,
and a hint copied onto an older unstamped frame has no bind to match.
Readers that never name the field ignore it on deserialize (the record
type has no unknown-field rejection), so a new writer's frames read
normally with older readers; the field is never served in a message
and never enters the prefix-digest projection (both operate on the
record value, not frame bytes). Frames without a hint stay unstamped.

The planner reads all of this from the layout (which indexes each
ref's frame locator, id, parentage, nested flag and hint at scan time;
the on-disk layout cache format 7 carries the same fields and older
caches miss). A packed candidate is planned only when the layout
proves page-local parentage to exactly one page-local, non-nested
exact-`Task` parent (aliases such as `functions.Task`/`subagent` are
layout-invisible, so their packed children are never planned and stay
on the legacy served-row fold), the row carries no nested-parent
lineage, the row carries a hint, and its id occurs once among the
page's packed rows (a duplicated id keeps keep-last dedupe semantics:
no copy is omitted). Presence verdicts are then re-capped for the
read's `contentLimit` from the stored lengths, exactly as the
materialized path caps them.

**Integrity is per-read — no prime, no cached trust.** Planning itself
does no pack IO; verification does read every omitted frame, but
deserializes zero packed records for eligible rows. The projected read
verifies every omitted frame against its own ref before folding — pack
present and not a symlink, frame SHA-256 equal to `pay`, the frame's
top-level id equal to the ref id, and, when the ref carries a hint, the
frame's `childFactsHintBind` equal to the bind recomputed from that
ref's id, parent, nested lineage, and hint (bounded depth-one probes,
no body deserialization) — and errors fail-closed exactly like a
resolved read of a corrupt frame: a body tamper after any prior read, a
changed `pay`/`off`/`len`, a foreign frame, an owner-id mismatch, a
hint-only tamper (usage, first-agent name, or content/thinking/error
verdicts edited on the owner line), a parent tamper, or a hint
transplanted onto an unstamped frame all error and never fold foreign
facts. There is no fallback that re-materializes a failed omission;
the read errors. Rows the plan does not omit
(hintless older refs, ineligible/unsupported shapes, multi-block rows,
nested rows, aliased/duplicated parents, duplicated ids) resolve and
deserialize exactly as before. The one repair case is a duplicated id
split across an omitted packed row and a served inline row of the same
id: that row alone is materialized by a targeted read and its omission
dropped, preserving keep-last dedupe. `runtimeProjection` (the cold
runtime read in §06) is unchanged and still resolves every frame it
retains.

**Opt-in delegation run records (ADR 0362).** For the two
`delegationRuns: true` read shapes in 06-host-rpc-protocol §4
(`session.get`), the Host may serve a supported history from additive,
durable, self-verified per-`Task`-call execution records linked to the
existing `callId`/`delegationId`/resume/nested identities — no new
session, no new entity id, and no rewrite of existing transcripts,
`child_ref` lines, or packs, which remain the canonical physical body
authority. This is the sole, narrow supersession of the "no second
persisted index" rule above and of ADR 0359 §7's deferred persisted
summary: both stand for every read that does not opt in. On a supported
history an honoured run-record read performs no pack I/O and no
per-child planning. Missing or unsupported old data takes the exact
legacy path (06-host-rpc-protocol §4: the echo marks whether a
run-record path actually served the read); an invalid record fails the
read closed with no empty fallback. Because the run-record read never
opens child bodies, body-only pack corruption is deferred to the
canonical/detail/child access that does open the body; full, detail,
and resume reads keep full integrity. Records are append-safe across
restart: a real append after restart — including the same-id `Task`
settlement snapshot refresh (§2.1 snapshots sidecar) and a late child
append — writes nothing to the run files; the fence (covered count,
`ownerStamp`, pack generation, retained-final revalidation) moves, so a
superseded facts or final row is never served, and the next opted-in read
rebuilds once from the live source. In-place child splices/replacements
and canonical `Task` parent replacements (e.g. a tail `update_message`,
whose parent-derived record fields can change while the owner fence
only grows) drop the snapshot wholesale (under the session write lock).

Format (schema 4, domain `pi-desktop.delegation-runs.v4`, beside the owner
transcript): `<id>.delegation-runs.head` (one JSON line, self-paying,
carrying `sessionId` and the generation, published last by temp+rename+
dir-sync) names the session+generation-scoped snapshot
`<id>.delegation-runs.gen<N>.snap` (header line plus one digested line per
run; the whole file is bound by the head's snapshot hash+length). There is
no tail/journal: child appends and `Task` snapshot settlements write
nothing to the run files. A snapshot is built once, on an opted-in read
that needs it (absent, fence-stale, or a wanted call not yet terminal),
behind a per-session singleflight registered before capture
(followers wait holding no global/session lock — an uninterruptible
wait, but the leader always releases it — then reload the winner;
the delegated `session.get` finish queues per-session in awaitable
RPC admission before the shared global heavy-finish bound, so its
same-session followers never consume that bound waiting here, while
synchronous builders still rendezvous on this singleflight), in
three phases (`ensure_runs`): capture the fresh layout facts and the
exact source epoch (owner stamp, pack generation, and the `Task`
snapshot sidecar stamp) under a short session write lock; fold each
needed settled call off-lock from the canonical layout + pack +
snapshot overlay, streaming child bodies in batches bounded by 128
rows and a target of 8 MiB encoded frame bytes plus the largest
single frame (encoded-byte accounting, not a RAM promise — parsed
overhead is additional) so a whole history need not be resident — no
global RPC `AppState` lock, root `.snapshots.lock`, shared snapshot
write guard, or per-session build lock is held across the fold
(capture and fold take no snapshot guard); serialize/write/sync the
snapshot temp outside those locks (bounded by the existing 64 MiB
`MAX_RUN_LOG_BYTES` slimming); then publish in the short final
session → snapshot guard → build-stripe window, which allocates the
next generation, revalidates the captured epoch and head generation
exactly, and does atomic renames only — the root guard is not held
across the full snapshot write, and the sidecar stamp is checked under
the guard so no `snapshots::accept` settlement can land between the
check and the head rename. A builder that loses the final window to a
competing builder over the same captured epoch reloads the winner's
generation when the epoch is still intact. No in-memory run cache is
added: verified disk records remain the repeat-read authority, so a
ready snapshot serves a
repeat opted-in read without re-folding. A crash before the head
rename leaves the previous head+generation authoritative; an orphaned
newer snapshot is unreferenced until a later build overwrites it. Each
record carries a `taskBind` to its `Task` row
(`taskMessageId`/`callId`/`delegationId`); the head binds the covered
message count, pack generation, and the owner fence
`ownerStamp = identity|len|mtime_ns|ctime_ns` — at equal length an exact
stamp is required, otherwise the record set is `Stale`. Head and snapshot
paths are symlink-fenced on read and write (on Unix `O_NOFOLLOW` at open;
on Windows `FILE_FLAG_OPEN_REPARSE_POINT` (0x00200000) via `OpenOptionsExt::custom_flags`,
no new dependency, so a reparse point opens as itself and the metadata refusal
rejects it; elsewhere the metadata refusal under the same locks, with digests and
session binds failing closed). Limits: retained final assistant row
≤256 KiB (larger ⇒ run ineligible ⇒ legacy fallback, never truncated into
the record); the serialized snapshot is writer-bounded to the 64 MiB loader
maximum (`MAX_RUN_LOG_BYTES`) — a run that does not fit is demoted to a slim
terminal-ineligible record (`snapshot-too-large`, final row and covered
digest cleared) if that slim line fits, otherwise omitted (the legacy fold serves it),
so a published snapshot is always readable and an over-budget header publishes
nothing, leaving the previous snapshot authoritative; `readFiles` per run is
bounded by total distinct-target bytes (64 MiB global max, deduped first-seen
order preserved via a hash set — there is no file-count cap, so e.g. 276 short
paths stay eligible; past the byte bound the run is ineligible ⇒ legacy fallback,
never a truncated list); pre-existing calls are recorded ineligible in the snapshot
header. Records also carry the per-call runtime-seed metadata the
`delegationRunHistory` echo needs after shortening (06 §4): distinct
directly-owned `childCount` including the retained final row,
`readFiles`/`readLineCount` under the runtime `extractReadFiles` rule (read
tools only, order-preserving dedup, `details.agent` authoritative), and
`lastRowAt` as the numeric maximum epoch-ms `createdAt` across all
children. Stale-vs-invalid: a source-fence mismatch (owner stamp, covered
count, pack generation — e.g. an outside writer, rewrite, or fork
replacement) never serves the stale snapshot; the opted-in read rebuilds
once from the live canonical source (short capture/publication locks,
off-lock fold) and serves the fresh view. A movement during capture or
the walk aborts the publish; the whole response retries from one
coherent captured source or serves legacy for that read — a page and
run records from different source epochs are never combined. On rebuild
from a `Stale` (but checksum-valid) v4
snapshot, a prior run is reused without pack IO only when its stamp/pack-gen
gate passes and the run's one ordered `coveredDigest` still matches a
digest recomputed from the fresh layout in one pass (each covered entry
hashes index/id/gen/off/len/pay/nested/kind/hint, domain-separated and
length-delimited; Task row before the covered count, no new child for
that call) — an unrelated append (e.g. a new `Task` B) therefore does not
discard a provably stable Task A, and repeated opens of A do not re-read the pack;
anything not proven (changed refs, inline children, older schema) refolds or takes
the legacy fallback, never trusting changed refs. Each record carries
exactly one compact `coveredDigest` (64 hex chars) instead of one stored
ref per child, so the snapshot footprint is fixed per call and does not
scale with the number of covered child bodies (a 23,406-message synthetic
fixture otherwise stored 22,068 redundant covered entries as 95.6% of a
7.535 MB snapshot). The digest is built from the verified records as they
fold and recomputed only when revalidating a prior subset against an
append suffix; unrelated appends do no pack IO. An older unshipped
sidecar carrying the per-child `coveredChildren` list remains readable:
on load the equivalent digest is rebuilt from its entries in memory
(inline lists rebuild to no digest and refold) and the list is never
written again. No schema bump: the owner/DB schema and the v28 gate are
unchanged. Publication, in the short final session → snapshot guard →
build-stripe window only, revalidates the exact source epoch captured
before the fold walk (owner stamp, pack generation, `Task` snapshot
sidecar stamp, and head generation), allocating the next generation
there, never adopting a concurrent mutation; holding the root
`.snapshots.lock` guard across the sidecar recheck and head rename
makes that component atomic against `snapshots::accept`. Capture and
fold take no snapshot guard. Build publication rendezvouses on a fixed
stripe set hashed by key (same key ⇒ same stripe, always locked; a
single stripe is taken per operation last in that window, after the
session write lock and snapshot guard, so no lock-order inversion
arises). Any checksum/bind/coverage/symlink failure under a
present v4 head fails closed (checksums verified before the fence).
The one load retry is bounded and race-only: a snapshot missing under
a just-read head retries only when the head changed or disappeared
meanwhile; an unchanged head with a missing snapshot fails closed.
Schema versions: a schema-2 interim (journal-format), schema-3, or schema-1 record
set is `Stale` — never served, replaced wholesale by the next build; a
schema newer than 4 is a hard error. Canonical child frames are verified
during the fold (frame id against the ref, recorded parent against the
call, no nested/structural misattribution, a stamped hint when present
must equal the derived hint; hintless v2 refs fold from the derived hint
alone). Settlement may arrive via the snapshot sidecar overlay. A settled
call becomes eligible, or terminally ineligible (recorded once, cheap to
revisit with no pack IO); still-active, duplicate, dispatch-refused (no
delegation id), or otherwise ambiguous calls keep the exact legacy
fallback. Session delete, owner rewrite/migration, and fork replacement
remove every run file with the owner — head first, joining the session
mutation lock that serializes edits/deletes against a builder's short
publication ownership — so an in-flight build can never resurrect deleted
files or publish stale records after an edit/delete; the `ownerStamp`
fence is the second defence. Write cost: zero extra syncs
per child append (the canonical append's own syncs are the only ones);
one snapshot publish per opted-in build. Backward compatibility: these
additive sibling files change no schema gate; no older-build/downgrade
behaviour on a profile containing run files is claimed, and
backup/copy/relocation paths must carry or remove the run files with the
owner file.

First-use migration converts one v1 session with child rows at a time,
under the per-session write lock, on a layout scan (identity probes may
serve v1 inline without migrating); a failed migration fails the read and
leaves the file untouched. The write lock is in-process only: the
supported deployment is one host per data directory, and concurrent
writers on one data directory are unsupported. Files with no child rows
stay v1 until a child
append or rewrite publishes v2. Projected rows are never written back: a
rewrite classifies by stored metadata, and a shell lacking pack bytes
errors instead of persisting.

Checkpoint proofs follow the split without changing older records
(`session.getCompactionSource`, §06-host-rpc-protocol): legacy
`sha256:<hex>` digests hash the full mixed prefix (parent and child) and
validate only against a full mixed read, forever; new captures use the
domain-separated main-only tag `sha256-main-v1:<hex>` over the parent-only
subsequence, anchored at the last parent row. Any chain containing a
non-v1 record, an unknown tag, or an anchor absent from the main slice
takes the full mixed-read slow path; purely v1 chains validate fast from
the main slice. An unknown tag never validates on either path. Mixed
chains validate per record against
the last validated base; idempotent re-append and `CONFLICT` semantics are
unchanged.

## 3. Connection bootstrap

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;      -- durable enough under WAL; app-crash safe
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;       -- 16 MB page cache
PRAGMA trusted_schema = ON;       -- required by the FTS triggers (§4.8); the DB
                                  -- is app-owned at a fixed path, never an
                                  -- untrusted input, so schema trust is safe
PRAGMA auto_vacuum = INCREMENTAL; -- set at creation, before any table
```

- Schema version lives in `PRAGMA user_version` (v15 = `15`). The v1 `meta`
  table is gone.
- host-core is the **single writer**; statements use `prepare_cached`; every
  multi-row write runs in one transaction.
- Boot maintenance runs before RPC service: one transaction marks every
  `plan_approvals` row with `status='pending'` as `interrupted` and every row
  with `execution_state IN ('queued', 'running')` as `interrupted`; it also
  aborts running turns and appends the recovery audit records. No process epoch
is serialized. An already-approved queued/running Plan/Goal interruption leaves
  `sessions.mode = 'agent'`. The transaction then proceeds to the normal
  `PRAGMA incremental_vacuum` and audit retention pruning (§9).
- Scoped-delete intent replay (§2.1) runs last inside `Database::open`,
  after the boot and collaboration maintenance above and before any
  inflight-message recovery can read an index a published transcript
  has moved past. A session whose replay fails is fenced in-process;
  open does not guess, drop the intent, or serve the stale index
  instead, and no direct entrypoint in that set — history/indexed
  reads, legacy search, search-context, appends, further deletes,
  revision/history writes, and inflight recovery — may serve or
  mutate on that stale index before recovery completes or fails
  closed for its scope. Catalog-wide readers recover tracked
  sessions and exclude any still-unresolved session locally
  (§2.1); they neither fail wholesale nor serve its stale rows.

## 4. Schema

### 4.1 kv — namespaced configuration

Replaces v1 `settings` + `meta`, and hosts plugin settings (spec 07-11 §5).

```sql
CREATE TABLE kv (
  ns         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
) WITHOUT ROWID;
```

| ns | contents |
|---|---|
| `app` | the settings blob (`settings.get/set`), `currentProjectId`. Optional `networkProxy` (`mode`/`url`/`bypass`) is a JSON field in that blob: `url`/`bypass` survive a switch to System or Direct and are applied only in Custom mode (issue #1541); no schema version bump (D340) |
| `ui` | non-critical UI state the renderer asks the host to keep |
| `cache` | model-refresh stamps, recent model refs (spec 13 §3) |
| `plugin:<id>` | per-plugin settings; uninstall = `DELETE WHERE ns = ?` |
| `projectMemory` | durable user-authored context keyed by canonical project path; structured values contain `format: "entries-v1"`, visual `entries`, derived `content`, and `updatedAt` |

The app settings JSON optionally stores `thinkingDisplayMode` (`detailed` or
`compact`). Missing values retain detailed presentation. This additive display
preference neither rewrites stored reasoning nor changes the database schema.

The settings blob may still contain legacy prompt-enhancement keys from an
earlier release. They are retained for rollback and downgrade compatibility,
but the host no longer reads or writes them as active preferences. When the
user installs and grants the standalone `pi.prompt-enhancement` plugin, Electron
copies valid legacy values into that plugin's private settings once (see
`04-ux/12-prompt-enhancement.md`). The migration marker is also stored in the
plugin's private data directory; the host settings schema does not change.

New config domains (e.g. MCP servers) start as a namespace; they graduate to
tables only when they need relations or indexes.

#### Renderer sidebar preferences (D093)

Sidebar organization is non-authoritative presentation state stored
best-effort under renderer localStorage key
`pi.desktop.sidebarPreferences`:

```ts
type SidebarPreferences = {
  sessionMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    collapsed?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectSort: "recent" | "created" | "oldest" | "name" | "manual";
  sessionView: {
    sort: "recent" | "created" | "oldest" | "name" | "manual";
    archived: boolean;
  };
  openProjectPaths: string[];
};
```

- Project keys and retained paths use normalized full paths; session keys use
  durable session ids. Duplicate/slash-variant paths are discarded on load.
- `projectSort: "manual"` and `projectMeta[*].order` store renderer-local
  project presentation order. Dragging a project title or using ArrowUp
  and ArrowDown on that title writes contiguous order values for the visible normalized paths.
  Missing or invalid values fall back to stable path order; pinned and archived
  priority remains applied before manual order. Session `manual`/`order` remain
  compatibility fields and are not exposed by the sidebar.
- Missing, malformed, or unwritable preferences fall back to empty metadata,
  `recent`, archived hidden, and the host-selected project. Preference failure
  never blocks a host operation.
- The record never contains transcript content, tool arguments, provider
  configuration, or secrets. Clearing it changes presentation only.
- `openProjectPaths` retains sidebar tabs. The selected workspace remains
  host-owned `kv(app, currentProjectId)` and is restored through
  `workspace.get`; the renderer does not persist a competing active path.
  Its order is the visit order the user built by opening projects: selecting a
  conversation in another project activates it without reordering the retained
  paths — an already retained path keeps its position and a project without a
  tab is appended last — so reading conversations never rewrites the stored
  order.

### 4.2 projects — places work happens

Replaces the v1 `workspace` singleton. Feeds the Settings Project archive index
(D066/D133), sidebar group-by-project (benchmark §3.8), and future per-project
defaults.

```sql
CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL
);
```

- Rows are auto-upserted by path whenever a workspace is opened, a session is
  created with a project path, or an import references one.
- Project paths are trimmed, separators are normalized to `/`, and trailing
  separators are removed before the unique-path upsert. Imports therefore
  materialize one durable logical project directory per distinct path.
- `projects.list` is the Project archive index source of truth. Renderer
  preferences may hide an archived project from the default sidebar, but cannot
  remove or hide its durable Projects-index row.
- A project row is a logical index entry. Import never creates an operating
  system directory: historical paths may be missing, remote, or read-only.
- The *current* visible workspace is `kv(app, currentProjectId)` — no singleton
  table, no partial-unique flag. Retained tabs do not add more current-project
  fields.
- Project memory is host-owned in `kv(ns='projectMemory', key=<canonical path>)`
  rather than renderer preferences. It is independent for every project path,
  capped at 32 KiB, and is loaded by Electron main when a project session
  starts. Visual entries are normalized and rendered to plain `content` for
  the runtime; legacy plain-text values remain readable and are shown as one
  untitled entry when opened in the editor. The runtime labels it as
  user-provided context so it cannot become a replacement for safety, tool, or
  collaboration rules.

### 4.3 providers

Same role as v1; `headers_json` + `compatibility_json` collapse into one
extensible `config_json` (shape per [12-provider-config-schema](12-provider-config-schema.md)).

```sql
CREATE TABLE providers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  vendor_key       TEXT NOT NULL DEFAULT 'custom',
  type             TEXT NOT NULL DEFAULT 'openai_compatible',
  protocol         TEXT NOT NULL DEFAULT 'openai_compatible',
  api_style        TEXT,
  auth_kind        TEXT NOT NULL DEFAULT 'api_key_and_base_url',
  base_url         TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  secret_ref       TEXT,
  default_model_id TEXT,
  config_json      TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  -- Owning plugin id for a row a plugin declared in `contributes.providers`
  -- (schema v17, ADR 0259). NULL is a user-owned row: the plugin refreshes its
  -- own fields on every load, while the user path may edit or delete only the
  -- rows it owns.
  owner_plugin_id  TEXT
);
CREATE INDEX idx_providers_owner ON providers(owner_plugin_id)
  WHERE owner_plugin_id IS NOT NULL;
```

### 4.4 models — catalog cache

Implements [13-model-catalog-and-selection](13-model-catalog-and-selection.md)
(v1's dead `provider_models` never did).

```sql
CREATE TABLE models (
  provider_id       TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'user',  -- bundled | discovered | user
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  context_window    INTEGER,
  max_output_tokens INTEGER,
  deprecated        INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
) WITHOUT ROWID;
```

Refresh (spec 13 §6/§9) upserts `discovered` rows and **never overwrites
`source='user'`** rows. Recent-model MRU stays in `kv(cache)` — it is a
bounded display list, not relational data.

### 4.5 sessions

```sql
CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider_id TEXT,                            -- loose ref, see below
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',   -- plan | agent
  title_source TEXT NOT NULL DEFAULT 'legacy'  -- legacy | default | manual | generated
               CHECK (title_source IN ('legacy', 'default', 'manual', 'generated')),
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  permission_mode TEXT NOT NULL DEFAULT 'inherit' -- D115: inherit follows settings
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  source      TEXT,                            -- import origin: claude-code | codex | opencode | pi
  deleted_at  INTEGER,                         -- plugin trash marker; null means active
  pinned      INTEGER NOT NULL DEFAULT 0,
  last_seq    INTEGER NOT NULL DEFAULT 0,      -- current message count / ordinal allocator
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_updated_id ON sessions(updated_at DESC, id DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;
```

Plugin imports add a host-owned origin sidecar. It is deliberately separate
from the core session identity and scopes every plugin read/write to the
`plugin_id` that created the row:

```sql
CREATE TABLE session_import_origins (
  plugin_id    TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  source_label TEXT,
  origin_json  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE(plugin_id, source_id, external_id)
);
CREATE INDEX idx_session_import_origins_plugin
  ON session_import_origins(plugin_id, source_id, created_at DESC);
```

- `provider_id`/`model_id` are **loose references** (no FK), like on `turns`:
  selection is `(providerId, modelId)` per spec 13 with custom ids always
  allowed, and built-in runtimes (e.g. `pi`) never exist in `providers`.
- `thinking_level` is the durable session selector. New and v2-migrated
  sessions default to `off`; capability resolution may clamp the effective
  request without rewriting the stored preference. Schema v19 adds `omit`
  (ADR 0295): send no thinking override. Existing rows keep their stored
  canonical values.

- `project_id` normalizes v1's free-text `project_path` (grouping, badges,
  hover-`+` new-session-in-project all become indexed lookups).
- `last_seq` is exposed as `SessionSummary.messageCount`. Appends allocate the
  next ordinal and full transcript rewrites reseat it to the current message
  count, so zero is the durable empty-session predicate.
- `title` is user-visible session metadata. The `session.rename` boundary trims
  and validates it to 1–80 Unicode code points before persisting it. A manual
  rename does not update `updated_at`, so changing a label cannot reorder
  recent activity; transcript rows, message count, and session state remain
  unchanged.
- `title_source` records `legacy`, `default`, `manual`, or `generated`. Schema
  v23 classifies pre-existing known placeholder titles as `default` and all
  other titles as `manual`; new session creation and manual rename write the
  corresponding source. `default` means "not chosen by the user and still
  replaceable": it covers a new session's placeholder and the deterministic
  first-prompt fallback, which host-core writes only while the stored title is
  still a recognized placeholder. A placeholder is recognized in every shipped
  locale, because the renderer writes its localized `chat.untitledTask` label
  when it creates a session. The standalone title plugin can read
  exact-title compare-and-set, so a manual rename wins a race.
- Import binds every non-empty normalized `projectPath` to `project_id`;
  path-less imports remain `NULL`. Re-importing a deterministic session id
  creates neither another session nor another project row.
- The schema `pinned` column is retained for project-index ordering and
  migration compatibility. D093 sidebar pin/archive/collapse state is the
  renderer preference overlay and does not require a schema migration. No
  `status` column: live running/waiting state is runtime truth, not durable
  truth; badge data comes from the latest `turns` row (§4.6) plus in-memory
  state.
- `source` + deterministic imported ids keep re-imports idempotent and let the
  UI badge imported sessions.
- `deleted_at` is a host timestamp used by the plugin `trash` operation. A
  trashed plugin session is hidden from normal session lists and plugin reads,
  but its transcript and origin remain until the owning plugin purges it. Core
  session deletion cascades the sidecar; purging also removes transcript files.
- `session_import_origins` stores the plugin/source/external idempotency key and
  the original `projectPath`, `modelId`, and `providerId` as history JSON. Those
  values never become active session bindings for plugin imports. A plugin may
  explicitly supply a host-created `projectId`; only that id becomes the active
  `project_id`, while the historical fields remain unchanged.
- `project_id` is also the tool-root authority for that session. Switching the
  visible workspace cannot redirect an in-flight or later tool call belonging
  to a different session.
- Forking a session copies its current active transcript into a new session
  row while retaining the exact `project_id`, provider/model, mode, thinking,
  and permission configuration. No parent/child column is stored: the result
  is an independent session, not a durable navigation tree.
- `mode` is the authoritative operating mode *(historical — v25 renames to `agent_id`; see banner)*. `plan` and `goal` mean the same pi
  Agent is negotiating a contract of that kind; neither ever selects another
  runtime. A live `pending` row
  in `plan_approvals` projects `awaiting_approval`; `execution_state` values
  `queued`/`running` project post-approval execution. Otherwise a Plan or Goal
  session is `planning` when its
  Agent is active or ready. The row's `kind` is what tells the two apart, since
  the projected state is shared. Terminal approval rows are historical
  durable records, not renderer gates; reject, expiry, or pending interruption
  returns live planning to editable state. The renderer may retain the latest
  proposal/execution snapshot per session only for its current lifetime from
  live Host events; `plans.pending` rehydrates only pending rows.
- New sessions default to the builtin primary Agent `default` (`agent_id`; the pre-v25 column was `mode`). Imported legacy `chat` values were normalized
  to `plan` *(pre-v25 record)*; forked sessions copy the durable mode but never copy pending,
  queued, or running approval rows.
- A message-scoped fork copies only the canonical prefix through the selected
  message. Assistant Edit uses that child and records the original/edited
  response tails in the child's existing `message_revisions` store; the source
  transcript and source revisions are never rewritten.
- Forks copy existing referenced files from `scratch/<sourceId>/pasted/` to
  `scratch/<childId>/pasted/` and rewrite message/checkpoint paths before
  indexing. Source deletion cannot remove the child copies. Unreferenced files,
  later-message inputs outside a bounded fork, and other scratch outputs are
  excluded. Missing expired inputs stay missing; no cross-session read grant
  is added. Handled fork failures remove copied inputs and child transcripts.

### 4.6 turns — one row per agent run

The persistence half of [10-session-state-machine](10-session-state-machine.md)
(`turn_runs` in the old logical model), and the rollup point for usage/cost.

```sql
CREATE TABLE turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'running', -- running | completed | aborted | error
  provider_id   TEXT,                            -- snapshot at run time, no FK
  model_id      TEXT,                            -- snapshot at run time
  error_code    TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json    TEXT,                            -- full provider usage (cached breakdown, …)
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX idx_turns_session ON turns(session_id, started_at DESC);
CREATE INDEX idx_turns_ended_at ON turns(ended_at DESC);
```

### 4.6a plan_approvals — immutable checkpoint and execution fields (schema v11) *(historical — tables inert since D670 / ADR 0343)*

The host writes each submitted Markdown snapshot to a new unique file under the
proposal kind's directory: `<workspaceRoot>/.pi/plan/` for a plan and
`<workspaceRoot>/.pi/goal/` for a goal. The existing `plan_approvals` row stores
the kind, the structured title/question, artifact metadata, and post-approval
execution descriptor. The file path is relative to the session workspace and
always has the form `.pi/<kind>/<unique-name>.md`. One table serves both kinds
(D198), so the single-pending-approval invariant, the execution queue, and every
index are shared rather than duplicated.

```sql
CREATE TABLE plan_approvals (
  request_id               TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id                  TEXT NOT NULL,
  tool_call_id             TEXT NOT NULL UNIQUE,
  kind                     TEXT NOT NULL DEFAULT 'plan'
                             CHECK (kind IN ('plan', 'goal')),
  plan_json                TEXT NOT NULL, -- exact submitted Markdown snapshot
  title                    TEXT NOT NULL DEFAULT '',
  question                 TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected',
    'expired', 'interrupted'
  )),
  action                   TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
  target_permission_mode  TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
  feedback                 TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  expires_at               INTEGER,
  resolved_at              INTEGER,
  error_code               TEXT,
  artifact_relative_path   TEXT,
  artifact_sha256          TEXT,
  artifact_size_bytes      INTEGER,
  version                  INTEGER NOT NULL DEFAULT 1,
  execution_id             TEXT UNIQUE,
  execution_state          TEXT CHECK (execution_state IN (
    'queued', 'running', 'completed', 'interrupted'
  ))
);
CREATE INDEX idx_plan_approvals_session
  ON plan_approvals(session_id, created_at DESC);
CREATE INDEX idx_plan_approvals_pending
  ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX idx_plan_approvals_one_pending_session
  ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX idx_plan_approvals_execution_queue
  ON plan_approvals(execution_state, created_at DESC)
  WHERE execution_state IN ('queued', 'running');
CREATE INDEX idx_plan_approvals_execution_id
  ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;
```

`plan_json` is the exact Markdown snapshot kept for the approval/execution
record; it is not a canonical wrapper. `title` and `question` are separate
structured fields. Each artifact file is immutable and unique, so a later
Plan/Goal turn creates a new complete snapshot/approval row and never replaces an
earlier file. Hash and byte size authenticate the file before approval, but the
approval UI may simply open the relative path.

Approval changes `status` to `approved`, sets `execution_id` and
`execution_state = 'queued'`, updates `sessions.mode` to `agent`, and stores
the explicit permission mode in one transaction. Reject/expiry leave the
session in its contract mode — Plan stays Plan and Goal stays Goal — and close
the active gate; a later prompt can create a new pending row. The new protocol
has no request-changes action; compatibility columns remain for older records.

At startup, before serving RPC, one transaction changes every `pending` row to
`interrupted` and every `queued` or `running` execution state to `interrupted`.
The associated running turn is aborted. There is no serialized process-epoch
column and no replay. A pending interruption leaves the session in its contract
mode, while an already-approved queued/running interruption leaves it Agent.
Renderer reload
within the same host can list the pending row and its original `expires_at`;
`plans.pending` returns no terminal rows, so rejected, expired, approved,
completed, and interrupted cards are not rehydrated.

Serves: mid-session model switches ("next turn only", spec 13 §4), the
per-message cost chip's session rollup (benchmark §3.2), failed/aborted badges
(§3.8), and retry lineage.

### 4.6b turn_queue — Host-owned turn queue (introduced in schema v15)

```sql
CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  session_message_id TEXT,
  user_message_id TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  voice_origin_json TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

- One row per prompt admitted behind an active turn (D375 / ADR 0213). The
  headless Agent Host module is the only writer through `session.queuePush`,
  `session.queueList`, `session.queueRemove`, `session.queuePrioritize`, and
  `session.queueReorder`; the store never starts a turn.
- `position` is per session and only grows, so a removed entry never
  reorders the rest. `principal` plus `idempotency_key` make a retried push
  return the same row; a reused key with a different `input_hash` fails with
  `IDEMPOTENCY_CONFLICT`. A session holds at most eight entries.
- `priority` (schema v18, ADR 0265) is `NULL` until the entry is promoted with
  "send now"; a promotion writes `MAX(priority) + 1` inside the session, so
  promoted entries are delivered first in click order and the remaining entries
  keep their `position` order. `queueReorder` swaps two adjacent non-promoted
  `position` values and refuses a promoted entry.
- `user_message_id` and `voice_origin_json` (schema v20) retain the stable
  user-message identity and optional Live Voice operation provenance across
  restart. They are metadata only: queue recovery still does not replay work.
  `IDEMPOTENCY_CONFLICT`. A session holds at most eight entries.
- `attachments_json` keeps the prompt's attachment references; bytes stay in
  the session scratch or project root like any other prompt attachment.
- After a restart the module lists every entry, holds each session's queue
  until a controller attaches, and drains one entry after the active turn's
  terminal event. Deleting the session cascades to its entries.

**Session Todo checklist — schema v21**

```sql
CREATE TABLE session_todo (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0 AND position < 50),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, position)
);
```

`sessions.todo_revision` and `sessions.todo_updated_at` retain ordering metadata
even when the checklist is empty. A host transaction updates those fields,
deletes the prior rows, and inserts the normalized replacement. The revision
advances for every successful write, including a clear. A unique partial
`in_progress` index enforces the single active item invariant at the database
boundary. Forks begin with revision zero and no rows; session deletion cascades
the rows.

The row content is bounded at 500 Unicode scalar values, contains no NUL, and
is trimmed before storage. TodoWrite is the only writer; renderer and sidecar
code access this state through host RPC.

### 4.6c session collaboration ledger — Host-owned delivery state (schema v16)

```sql
CREATE TABLE session_collaboration_links (
  session_id            TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  created_by_session_id TEXT NOT NULL,
  plugin_id             TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);

CREATE TABLE session_collaboration_messages (
  id                    TEXT PRIMARY KEY,
  plugin_id             TEXT NOT NULL,
  source_session_id     TEXT NOT NULL,
  source_title          TEXT NOT NULL,
  target_session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target_title          TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK(kind IN ('task', 'message', 'completion')),
  content               TEXT NOT NULL,
  status                TEXT NOT NULL CHECK(status IN
    ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  notify_on_completion  INTEGER NOT NULL DEFAULT 0,
  turn_id               TEXT REFERENCES turns(id) ON DELETE SET NULL,
  reply_to_message_id   TEXT,
  idempotency_key       TEXT NOT NULL,
  remaining_hops        INTEGER NOT NULL,
  permission_ceiling    TEXT NOT NULL CHECK(permission_ceiling IN
    ('ask', 'accept-edits', 'auto')),
  result                TEXT,
  error                 TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE(plugin_id, source_session_id, idempotency_key)
);

CREATE UNIQUE INDEX idx_session_collaboration_turn
  ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
CREATE UNIQUE INDEX idx_session_collaboration_receipt
  ON session_collaboration_messages(reply_to_message_id)
  WHERE kind = 'completion';
```

- The ledger is the authoritative identity and lifecycle record for a
  plugin-mediated delivery. `source_session_id` and `target_session_id` are
  real durable Session IDs; titles are display snapshots only. `turn_id` is
  assigned when the target actually begins the delivery, not when a plugin
  creates the record.
  `source_session_id` deliberately has no foreign key, unlike
  `target_session_id`, which cascades, so a delivery record and its completion
  receipt outlive a deleted sender. Read projections therefore report such
  references with `available: false` instead of dropping the row.
- `turn_queue.session_message_id` binds a queued Agent Host admission to its
  ledger row. A retry with the same `(plugin_id, source_session_id,
  idempotency_key)` returns the original delivery; changing its target, body,
  kind, or callback flag fails with `IDEMPOTENCY_CONFLICT`.
- A callback is a `kind = 'completion'` row with
  `reply_to_message_id` pointing at the original delivery. The partial unique
  index and the host settlement transaction make callback creation
  at-most-once. Callback bodies contain a bounded result/error projection; the
  original target transcript remains the full source of truth.
- The host snapshots the sender's effective permission ceiling and rejects a
  target whose current effective mode exceeds it. Autonomous chains decrement
  `remaining_hops`; completion rows cannot create another automatic callback.
- On startup, queued work that still has a `turn_queue` row remains held for
  the Agent Host controller. Running work and queued deliveries without a
  queue admission are marked `interrupted`; the startup fence never replays a
  turn without a new controller admission.
- Collaboration provenance is stored in the transcript line's `meta` as
  `sessionMessage` and is projected to the UI as `UiMessage.sessionMessage`.
  Host validation prevents forged, stripped, edited, or regenerated
  collaboration input from becoming ordinary human input. This metadata is
  additive and does not require a column in `messages`.

### 4.7 messages — transcript index

The transcript itself is the per-session JSONL file (§2.1); this table is its
derived index: one row per message carrying ordering, promoted filter columns,
and the extracted plain text that feeds FTS. Tool calls are rows in the
stream (as today) with `text = NULL`.

```sql
CREATE TABLE messages (
  mid          INTEGER PRIMARY KEY,             -- stable rowid: FTS anchor, VACUUM-safe
  id           TEXT NOT NULL UNIQUE,            -- caller-facing uuid (optimistic UI); colliding provider toolCallIds remap to {sessionId}:{id} (D444)
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES turns(id) ON DELETE SET NULL,
  seq          INTEGER NOT NULL,                -- per-session ordinal
  role         TEXT NOT NULL,                   -- user | assistant | tool | system
  tool_name    TEXT,                            -- promoted for tool rows (filters, audit joins)
  is_error     INTEGER NOT NULL DEFAULT 0,
  text         TEXT,                            -- extracted plain text (search/preview); NULL for tool rows
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);
```

**Block vocabulary** (open set — new types need no migration; stored in the
transcript file's `blocks` array):

```ts
type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; callId: string; name: string; args: unknown;
      status: "ok" | "error" | "denied"; result?: unknown;
      completedAt?: string; durationMs?: number;
      toolUsage?: ToolTokenUsage }
  | { type: "attachment"; kind: "image" | "file" | "session"; name: string;
      ref: string /* attachments/<sha256>, absolute path, or session id */;
      mimeType?: string; size?: number;
      text?: string /* bounded referenced-conversation excerpt */ }
  | { type: "hostedSearch"; status: "searching" | "completed" | "failed";
      rounds: Array<{ id: string;
        status: "searching" | "completed" | "failed";
        kind?: "search" | "openPage" | "findInPage";
        query?: string; url?: string;
        sources: Array<{ url: string; title?: string }> }>;
      replay?: Array<{ type: "hostedSearch"; phase: string;
        blockId?: string; name?: string; input?: unknown;
        status?: string; isError?: boolean; wire?: unknown }> };
```

- Tool results are stored **post-truncation** (16-tool-result-limits); full
  raw output is not a storage concern.
- A user attachment block stores only kind, display name, MIME/size metadata,
  and a ref. Image bytes are content-addressed under `attachments/` before the
  turn is dispatched; transient base64 used to build a pi-ai
  image block never enters the transcript, database, or renderer message.
  Non-vision and oversized-image turns retain a safe scratch/project `@path`
  fallback for the model. Replayed content-store images use
  `scratch/<sessionId>/replayed/` when a path fallback is required. Images
  above the inline bound are hashed and copied with streaming file operations;
  startup and history hydration must not load the whole image into memory.
- A `kind: "session"` block is a conversation reference: it stores the session
  id it names, the display title, and the bounded excerpt quoted to the model,
  so a later turn reads the same reference instead of re-reading the referenced
  conversation. The excerpt bound, the same-project rule, and the
  `<session_reference>` prompt block belong to the reference contract
  (`04-ux/08-component-spec.md` §20B); the host stores exactly what it is given
  and never reads the referenced session to build one.
- Assistant thinking is stored only in `thinking` blocks inside the file. The
  derived `text` column contains final answer text, so transcript search and
  answer previews do not expose or mix reasoning.
- Per-response usage/model metadata rides in the file line's `meta` object;
  `turns` holds the summable rollup — no `json_each` at query time. Optional
  response stream duration and estimated tool token footprints are preserved
  with the message metadata so the context inspector survives reload.
- A tool row may carry the provider-issued call id the runtime supplied as
  `meta.providerToolCallId`. The host preserves it verbatim across writes
  and reads; it never enters the canonical blocks or visible content, is
  never a query, identity, or permission key, and stays absent on rows
  written before it existed. No column or migration: like the attribution
  fields below, it is line metadata.
- Ordering: `seq` is allocated O(1) inside the index transaction via
  `UPDATE sessions SET last_seq = last_seq + 1 … RETURNING last_seq`; the
  file's line order is the same ordering. `UNIQUE(session_id, seq)` doubles
  as the covering index for index scans; transcript *content* loads from the
  file, not this table.
- The index is derived state: losing a row (crash between file append and
  index commit) degrades search for that message until the next full rewrite,
  but never loses content.
- `mid` (explicit INTEGER PRIMARY KEY) pins rowids across `VACUUM`, which the
  FTS external-content mapping depends on; `id` stays the wire-format uuid.

### 4.7a Subagent attribution (D201, ADR 0062)

Rows a subagent produced are stored in the same transcript file and the same
index as the parent's; what marks them is two fields in the file line's `meta`
object, written by host-core when the sidecar sends them:

```ts
meta.parentToolCallId?: string  // the `Task` call that spawned the delegate
meta.agentName?: string         // the definition name, e.g. "general"
```

No column, no table, no migration: attribution is metadata about a message, and
promoting it would buy a query nobody makes.

Both fields survive reload, which is what makes a restored session nest exactly
like a live one (`04-ux/08-component-spec.md` §9.9). Two consumers read them:

- The renderer groups attributed rows under their `Task` row and renders them
  one level in; the turn stream and the minimap never see them.
- The session runtime **excludes** attributed rows when it rebuilds model
  context on restore. The parent only ever saw the delegate's report, which is
  the `Task` tool result and is stored as such; replaying the delegate's own
  rows would both misrepresent the conversation and reintroduce the context cost
  delegation exists to avoid.

Retention and deletion treat them as ordinary rows: a deleted session takes its
delegate rows with it, and regenerate archives them with the branch they belong
to.

### 4.7b Scoped reads and the delegation overlay (ADR 0335)

The transcript file stays the single physical record; scoping is a read
selection over it, so no write changes shape when a surface asks for one.
`session.get` with `{ kind: "main" }` selects physical message lines without
`parentToolCallId`; with `{ kind: "delegation", id }` it selects that chain's
direct child rows, resolved from the chain's `Task` call ids and their
`Task(resume)` continuations (ADR 0279). Neither form renumbers lines, so the
layout index and its versioned cache keep addressing the same offsets
(ADR 0127), and an unscoped read returns the projection it returned before.

An id that resolves to no chain yields no session at all, while a chain that
resolves but has emitted no child row yet answers with an empty page whose
display context is that chain's own `Task` / `Task(resume)` rows. A resolved
chain therefore always has that context; an empty context means the id named no
chain, so that read returned no session instead of an empty page.

A delegation's recorded state — its progress checkpoints and the final report —
is read from the append-only `<sessionId>.snapshots.jsonl` sidecar beside the
transcript. Each accepted update is one line,
`{ type: "snapshot", schema: 1, sessionId, savedAt, callId, delegationId,
message }`, and the newest accepted line for a `(callId, delegationId)` pair
wins on read — the same last-record-wins shape `revisions.jsonl` already uses.
A line is accepted only when it names the same message id, the same `callId`,
and the same `delegationId` as the row it would replace, when that base row is
still `running`, and when the installed handoff checkpoint generation it carries
does not move backwards; a line identical to the row it would produce is not
written, so a repeated settle does not churn the sidecar. Lines are appended,
never rewritten in place, and no read replaces the historical root `Task` line,
which keeps the snapshot its dispatch wrote: a settled row is never reopened and
the final report is stored as the run produced it (never summarized or
truncated by the snapshot writer).

Under the opt-in delegation run records (ADR 0362, §2.1 above), a same-id
settlement refresh through this sidecar is one of the appends a run
record must safely update or invalidate against: the record path must
converge to the settled row this overlay produces, exactly once, and
never serve the pre-settlement fact or final row after the refresh is
durable.

The transcript keeps its full launch row, so a row whose base status is already
settled — settled in place by an older build — wins over a stale sidecar entry
and is read unchanged. Only a still-`running` base row can be overlaid, which is
what keeps an older build's in-place settlement, a session copy, and a revived
revision from regressing.

The sidecar is derived state, reconciled against the rows it describes rather
than swept by age. `session.delete` removes the file with the session. A
transcript rewrite (truncation, revision switch, fork, or any full write) folds
the accepted overlay of every `Task` row it keeps into the rows it is about to
write, materializes those effective rows before the atomic swap, and prunes the
sidecar only afterwards; a failed prune is a warning, because the rewritten
transcript is already the authority and a harmless settled overlay remains. A
row an explicit single-line edit already changed is not overridden by its
overlay — the caller's content wins and the entry is dropped with that rewrite —
while entries whose launch row the rewrite drops survive for a later revision
restore until the row is seen again or the session is deleted. There is no
time-based sweep.

One path is deliberately not a rewrite for this purpose. A proven safe
ordinary scoped `turn`/`after` pure discard (the §5 splice) leaves both the
retained inline `Task` launch bytes and the existing accepted overlay for its
exact `(callId, delegationId)` pair unchanged: it does not fold the overlay
into the owner file and does not opportunistically prune the sidecar, so the
settled report is neither duplicated into the launch row nor rewritten.
Effective readers apply the preserved overlay exactly as before, so no report
is lost. Full, legacy, and fallback rewrites keep the fold-and-prune behavior
above; a required single-message edit still forgets its entry; entries for
dropped launches survive per the revision semantics above; and session
deletion still expunges the whole sidecar. This changes no sidecar or
transcript format, cache, public API, or migration.

Append-triggered convergence is separate from that prune. Superseded
volume is one directly tracked O(1) scalar per cache entry, incremented
by the previous live line's length each time a fully accepted schema-1
line replaces it (foreign, malformed, newer-schema, and torn bytes never
count); the live side of the trigger is the sum of the resident latest
spans taken at plan time. Latest-per-key accounting therefore costs the
same at any file size and there is no per-update range set to overflow
or release, and no second accepted-bytes total is kept.
Once an append is durable, if that scalar is at least 8 MiB, at least the
fold-failure backoff floor, and at least half the live bytes, the append
queues coalesced background maintenance for its session and returns; it
never folds synchronously. A single process-wide worker stages the fold
outside every lock: a complete schema-1 line for this session in plan
territory that is not the latest range for its key drops, and every other
byte — live, foreign, malformed, newer-schema, invalid UTF-8, appends
after the plan, and any torn tail — is copied verbatim; only the newest
line per key can drop, never the live one. Publication takes the shared
write guard only briefly, revalidates the source stamp (file identity,
length, mtime/ctime) taken from the pinned source handle, grafts a tail
that only grew during staging verbatim when that growth is at most
8 MiB, and otherwise aborts and restages outside the guard against a
fresh plan; any other source change likewise restages, with at most
three stale restages per turn before the job is re-queued. A maintenance
turn publishes at most once. A pure no-growth publish (nothing appended
during staging and no post-plan bytes in the staged source) ends the
turn: the resident cache entry is then rebased in place only when that
is provably exact — its identity and complete length still describe the
staged source and every live span remaps length-preservingly to its range
in the published file, all proven before any span mutates; content,
charges, and torn-tail classification survive verbatim, obsolete
accounting resets to zero in the new file, and the backoff floor is
cleared. Any mismatch leaves the entry untouched and falls back to
conservative invalidation (the next access cold-reloads), so a no-growth
fold does not re-parse the file it just published unless that proof
fails. A grafted publish — any growth during staging or post-plan bytes
already in the staged source — instead invalidates the entry
conservatively, ends the turn after that one publication, and re-queues
the session at the back of the queue, behind every already-queued
session, so the next session runs before this one restages; appends
queued during the turn coalesce into that same back-of-queue entry. A
finite burst therefore still converges even after its final append has
returned, one publication per turn. There is no
file-size ceiling: a cold oversized sidecar converges on its first
qualifying update exactly like a hot one. The one append-only exception
is a file whose identity is unavailable, where no publish can be made
safe against delete-and-recreate aliasing; that run stops without
swapping and is not retried in a tight loop. A failed fold warns only,
keeps the parsed cache, and retries only after obsolete bytes grow a
further 8 MiB past the amount recorded at the failure, instead of
re-staging on every append. At host shutdown, after request tasks
drain, queued maintenance is drained under a bounded wait; a turn
continuation queued by a grafted yield or a stale-exhausted turn is
accepted even after shutdown begins and is drained with the existing
work, while new external queues stay refused; jobs still queued at that
bound are dropped with an error log rather than hanging shutdown; work
that completes leaves no stage temp or marker behind.
The parsed overlay cache behind those reads is process-local derived
state and is budget-managed independently of the sidecar: at most 128
session entries and a 64 MiB estimated-charge target across them (the
same budgets as the layout cache), evicted least-recently-used by last
`with_cache` use, only when a publish lands over budget. The byte
figure is only an eviction-accounting estimate — not a hard memory
bound and not an RSS measurement — so the pinned oversize entry
admitted alone (below) can exceed it by itself. An entry's
charge is updated incrementally where its newly parsed lines land —
owned string capacities and JSON bodies of each cached message, the
index keys, the span tuples (including each live line's charge), and
a per-entry aside — never by re-walking
resident messages on a read, so a cache hit stays O(1) in cache size.
Evicting an entry drops only the in-memory copy; the sidecar is
untouched, and the next access re-parses appended complete lines from
the last known offset (or from zero for a cold load). One entry whose
own charge exceeds the byte budget is admitted alone, all other
resident entries evicted, rather than never cached: evicting the one
hot oversize session would force a whole-sidecar re-parse on every
append/read, which is worse than holding its live overlays; with
several oversize sessions alternating, each switch re-parses once and
at most one oversize entry is ever resident. Fold-failure backoff is
not stored in the overlay entry: it lives in a separate bounded
registry (128 entries, LRU by last failure) keyed by session and file
identity, so overlay eviction plus reload — which re-derives the same
obsolete total from disk — cannot by itself lose the floor and loop a
failing fold on every append. That registry is itself bounded,
however: once more than 128 sessions have failing folds, its LRU
eviction can drop a floor and allow an earlier retry after reload.
The floor is loaded into the entry on each access and is cleared
when the sidecar itself is invalidated: session discard,
transcript-rewrite prune/forget, a successful fold,
the file vanishing on a load, or a load finding a different file
identity from the recorded one. That identity check runs on every
load, resident or not (including after overlay eviction), so a
replaced sidecar's old floor is dropped rather than gating the new
file. Neither budget changes the sidecar format, the write lock, or
any read result: a cache miss is a re-parse, never different content.
a fold's staged copy goes to a unique per-session temp, is synced, and
is swapped atomically under the guard; a failure before the swap leaves
the sidecar untouched and removes the temp this call created. Each stage
temp carries a companion marker file (the temp name plus `.stage-lock`)
whose exclusive lock the staging owner holds for the stage's whole life,
created and locked before the temp is visible, so a crash-orphaned stage
is provably ownerless once its marker lock is free.
All sidecar writes — append, fold, rewrite/prune, forget, and discard —
are serialized across processes by one shared, persistent lock file
(`sessions/.snapshots.lock`, created lazily on first sidecar write and
never renamed, replaced, or unlinked, so its inode is stable across sidecar
atomic renames and no per-session lock residue exists to race on delete).
An operation on a session with no sidecar (a rewrite, forget, or discard
during session deletion) creates no lock file at all; an existing lock
file is never unlinked, and a session's own leftover fold stages are
reaped under the lock only when their marker lock is free — once per
genuine fold turn for that session (the plan is computed first, so a
no-work job pays no whole-sessions-directory scan) or on its discard —
never while a live
owner's marker stays locked; on a platform refusing file locks a stage
is skipped rather than deleted blind, so its residue can remain until
the session's stages are otherwise removed.
Writers take it with blocking `File::lock` (stable since Rust 1.89; the
repo carries no `rust-version` pin and CI floats on current stable) and
hold one acquisition through the append and cache refresh; the append
then releases the guard before queueing maintenance, and a fold stages
outside the guard, takes it only briefly to create stage files and to
publish, and never re-acquires it recursively — helpers under a held
guard never re-acquire. A mandatory write (append,
rewrite/forget, discard) that cannot take the lock fails explicitly; it
never skips silently and never writes unprotected, so an explicit edit's
`forget` cannot report success while its old entry survives to resurrect.
A file-identity/length check alone is not cross-process exclusion and is
never used as one. Concurrent writers on one data directory remain an
unsupported deployment (see the single-writer invariant in
`packages/shared/src/announcement-order.ts`); the lock only removes the
lost-append window for the desktop/pi-host overlap and orphan-restart
races that deployment can still produce, without changing startup or
adding an application-wide lock. The fold never changes which line a
reader resolves, never touches the newest line for a key, and never
drops an entry whose launch row a rewrite dropped.
Delegation-run records are not snapshot-sidecar writes, but their final
publication does take this lock: only in the short session →
snapshot-guard → build-stripe window, protecting the sidecar source
check through the head rename against `snapshots::accept`. Capture and
the off-lock fold take no `.snapshots.lock` acquisition and hold no
such lock across the fold; they are fenced by exact
owner/pack/`Task`-sidecar source-epoch revalidation (see “Opt-in
delegation run records” above). The shared lock's cross-process role
for `.snapshots.jsonl` append/fold/rewrite is unchanged.
A torn tail, another session's line, a `schema` this build cannot
interpret, and a complete line with invalid UTF-8 are skipped on read —
the reader is byte-based, so one garbage line is never fatal and never
poisons later reads — and are copied back byte-for-byte by fold and
prune, so a newer build still finds its data; none is ever presented as
a recovered delegation. An unterminated tail is never accepted and never
supersedes the newest complete line, at any file size. The reader scan
already buffers that tail line to find it, so it classifies the tail
there — a tail that fully parses as this session's schema-1 line is
recorded in the cache — and the next append fences exactly that shape
using the cached classification, never by re-reading the tail: it writes
the suffix ` #torn-tail-fenced` and a newline before its own record, so
the tail's original bytes remain verbatim as the prefix of the same
physical line but the line can never parse, and therefore can never be
promoted into an overlay by that terminating newline (which is what the
main transcript's append does, and is correct there). No file-size
ceiling bounds this classification or the fold's superseded accounting;
neither is ever an exception to it. Every other tail (foreign, newer-schema,
malformed, invalid UTF-8) keeps the plain termination and stays
unaccepted either way. A mandatory `forget`/prune instead removes an
excluded parseable tail outright — a tail-only sidecar included — like a
complete excluded line, so an explicit edit cannot be resurrected by a
later append either.

The fence suffix is added bytes on a line no build will overlay again;
that is the deliberate recovery tradeoff for torn tails. It is safe
because an unterminated tail is a write that never completed — its
`sync_data` never returned success, so no caller was ever told that
snapshot was durable, and the transcript, which is the authority for
confirmed content, never contained it. The alternatives are worse: a
bare newline would silently promote unconfirmed (possibly forgotten)
content to newest-overlay status, and truncating would destroy the
bytes. Confirmed-complete lines are never fenced, truncated, or
altered, and a fenced line is preserved verbatim by later folds/prunes.
Corruption liability stays with the sidecar as derived state: corrupt
or foreign bytes are never presented as a delegation, a transcript
rewrite folds accepted overlays into its rows before pruning so sidecar
damage cannot lose a transcript-confirmed report, and the only content
this recovery semantics declines to recover is the unconfirmed torn
tail itself.

Prune/rewrite runs as two streaming passes under the shared write lock.
Pass 1 records, per fully accepted schema-1 line of this session, only
the newest physical range for its `(callId, delegationId)` key — a map
bounded by key count, plus one buffered line, so memory does not grow
with file size; pass 2 then copies bytes verbatim except lines the
predicate drops, superseded lines of retained keys, empty lines (the
historical rewrite behaviour), and an excluded parseable tail as above.
The cost is two logical reads and two parses of the file while holding
the lock; that is the accepted bound in exchange for never materialising
the whole sidecar in memory, at any file size (the append-triggered fold
above runs as background maintenance at any file size, staging outside
the lock and taking it only to publish). When
nothing would be dropped, a rewrite writes nothing and creates no temp.
Otherwise output goes to the session temp, is synced, and is swapped
atomically; a failure before the swap leaves the sidecar untouched and
removes only a temp this call created. Mandatory writes (`forget`,
`discard`, append) surface that failure as an explicit error, never a
silent skip; a prune after an already-durable transcript rewrite is the
one warn-only case, because the rewritten transcript no longer needs
the sidecar to be correct. Sessions that never had a sidecar read
exactly as before. No SQLite table is involved, and introducing one
would need a migration and its own tests.

### 4.8 messages_fts — full-text search

The legacy `search.query` message search uses a trigram tokenizer for CJK and
substring matches; queries shorter than 3 chars fall back to `LIKE` on
`messages.text`. The desktop session search below reuses this index with a
Unicode-aware literal verification step.

Desktop session discovery (`search.sessions`) counts every matching indexed
user/assistant message before paginating by session. It excludes sessions with
`deleted_at` set and treats title/project matches separately from body counts.
FTS queries are quoted literals and all candidates are verified with a
host-owned Unicode lowercase literal predicate. Short queries and non-ASCII
case mappings use that predicate directly, preserving title search behavior
and keeping message retrieval consistent with renderer highlighting. `%`, `_`, quotes, and
backslashes are literal text. Snippets surround the match, including short CJK
queries, rather than always taking the start of the message. Context navigation
resolves stable IDs against physical JSONL positions, and displays canonical
JSONL text without modifying SQLite or the live transcript cache. See
[ADR session-content-search](../../adr/session-content-search.md).

Public search never observes a `Task` settlement held only in its snapshot
sidecar entry, and neither search surface reads the sidecar. Discovery
(`search.sessions`) counts, paginates, and snippets from indexed
`messages.text` over user/assistant rows; a `Task` tool row stores no index
text (`record_index_text` is `None` for `tool`), so report text that exists
only as sidecar text is unsearchable by construction. Context
(`search.context`) resolves a stable ID against physical JSONL positions and
projects the raw window without applying the snapshot overlay: every field
it serves from a record (`id`, `role`, `created_at`, `tool_name`, and
`content` from `record_index_text`) is overlay-invariant for a `Task` row —
an accepted snapshot replaces only the changed tool-call block's
`result`/`text`, and a tool row's index text is always `None`, so its
`content` is empty with or without the overlay. Applying the overlay would
charge a whole-sidecar read to every context window for no observable
difference. The effective row remains available on the ordinary session
reads that expose result details, and previous/next match navigation
follows the indexed text (§5, stale-turn outbox replay).

```sql
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content='messages', content_rowid='mid',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.mid, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(messages_fts, rowid, text)
        VALUES ('delete', old.mid, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
      SELECT 'delete', old.mid, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text)
      SELECT new.mid, new.text WHERE new.text IS NOT NULL;
  END;
```

Session titles are searched with a plain scan (sessions number in the
hundreds; no second FTS table). Index maintenance uses triggers rather than
application code so that **cascade deletes** (session → messages) clean the
index too; this is why `trusted_schema = ON` is part of the bootstrap. DDL
validated end-to-end (insert/update/delete/cascade + CJK trigram match) with
`sqlite3` 3.43+.

Stored-row comparison and the scoped-delete certificate (§2.1) do
not certify this shadow index, and ordinary scoped deletes, replay,
and tail cuts run **no** FTS5 integrity-check, rebuild, or global
WAL checkpoint: the index invariant is exactly the `messages`
triggers above (the baseline fast path). A candidate design that
gated ordinary deletes on a global rank-1 integrity-check was
measured at a 20x cold regression (127ms to 2610ms cold on a
128MiB index; the second delete 28ms) and was removed — no global
FTS work may ride an ordinary delete. Direct FTS shadow writes
(bypassing the triggers) are therefore out of contract: ordinary
paths neither detect them globally nor repair them. They do move
`total_changes()`, so a planted certificate misses conservatively
and the next delete revalidates this session's survivors strictly
(bounded local work), but the shadow hole itself carries no
repair guarantee on any ordinary path. The uncertified fallback
remains the strict survivor comparison (and reseat on drift) for
the affected session only, on cold and restart paths especially;
no latency guarantee is made for it.

### 4.9 message_revisions — regenerate history index

Archives discarded regenerate branches so users can page previous variants
without stacking them in the live transcript (D105/D109). One row is one
linear branch rooted at a user turn; the branch **payload** lives in the
append-only `sessions/<id>.revisions.jsonl` (§2.1), keyed by
`(rootUserId, revisionIndex)`. A branch that is still live stores a reference
(`revision_live`) instead of a second copy of a transcript suffix the session
already has; see §2.1.

```sql
CREATE TABLE message_revisions (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_user_id    TEXT NOT NULL,            -- wire id of the root user message
  revision_index  INTEGER NOT NULL,         -- 1-based per (session, root)
  is_active       INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0, -- pager label, no payload parse
  created_at      INTEGER NOT NULL,
  UNIQUE (session_id, root_user_id, revision_index)
);
CREATE INDEX idx_message_revisions_root
  ON message_revisions(session_id, root_user_id, revision_index);
```

- Live transcript remains the active branch only (transcript file + index).
- Switching a pager entry reads the branch from the revisions file, rewrites
  the live transcript file, rebuilds index rows, and flips `is_active` —
  the revisions file itself is never rewritten.
- Cascade on `session_id` clears index rows; file deletion rides on session
  deletion.
- `root_user_id` is the stable regenerate-family key. Live rewritten user
  prompts may carry a new message `id`, but `meta.revisionRootId` keeps
  pointing at the original family so later regenerates append to one set.
- Root user `meta` also stores `revisionCount` / `activeRevision` for the
  transcript pager; those fields are presentation metadata, not a second source
  of truth for branch payloads.
- The branch that finished a turn is archived by `session.saveActiveRevision`,
  which reads the transcript, appends the revision line, and stamps the root's
  pager metadata inside one host call. The stamp rewrites only the root's own
  transcript line, and the file is re-read at write time, so an assistant or
  tool line appended by the persistence outbox in the meantime survives. A
  whole-transcript rewrite from a snapshot taken outside the host lock would
  delete it (ADR 0060).
- A branch keeps growing after its archive: later prompts append to it and an
  error-ended turn never reaches `agent_end`. So every operation that discards
  the live branch first writes it back over the revision it belongs to (D307):
  `session.activateRevision` re-archives the live branch of the family from
  the durable transcript before the switch, `session.truncateFrom` archives the
  discarded tail on regenerate/retry (refreshing the stamped variant, or
  minting an inactive one), and `session.saveActiveRevision` refreshes an
  already-archived index instead of skipping it. The refresh is one more line
  in the append-only file (last record for `(rootUserId, revisionIndex)` wins)
  plus a `message_count` update. The variant named by the live root's
  `activeRevision` stamp is the one refreshed; a stamped variant with no index
  row yet (its turn failed before archive) is stored as its own new variant,
  never over a previous one.
- Both publications are interruption-recoverable (ADR 0366, §2.1): the
  switch's live-family and dropped-family archives and the truncate's
  discarded-tail archive are planned into the intent (full payload,
  `Refresh`/`Mint`; oversize payloads staged in the content-addressed
  stage blob bound by digest, §2.1) and appended only after the
  checked publish (append-once on replay: a retry finding the record
  already latest writes nothing); the leftover-turn abort
  and the active flip are deferred into the same scoped
  `synchronous=FULL` transaction as the reseat, with synced archive
  files in place before that commit and the intent unlinked only
  after it (both activation reseat branches included), so an
  interruption between the transcript publish and the index commit
  reopens to exactly one coherent side — the published branch or
  kept prefix with its known
  exact `turn_id` links retained (unknown ownership staying unknown)
  and active selection, or the intact old state with no leaked
  archive, abort, or selection effect — and ambiguity (equal
  ids/counts/metadata, a missing or corrupt target branch, missing
  intent evidence) fences the session instead of guessing or taking
  a blind-reseat fallback. Per-operation guards are unchanged
  (§2.1): truncate guards only its first discarded row and aborts
  rather than refuses a running turn; activate has no scoped-discard
  guard. Revision-variant deletion (`scope: "revision"`) is a
  separate scope and is not journaled by this. Checkpoint provenance
  is unchanged: a checkpoint survives only while its boundary remains
  in the published sequence and its source still validates.


### 4.10 artifacts — files a session produced

Backs the Artifacts surface (benchmark §3.7). v1 planned to derive this from
`audit_log`, but audit payloads never recorded file paths; an explicit
projection is precise, indexed, and survives audit pruning.

```sql
CREATE TABLE artifacts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,               -- absolute, workspace-resolved
  op         TEXT NOT NULL,               -- write | edit | delete
  turn_id    TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
) WITHOUT ROWID;
CREATE INDEX idx_artifacts_time ON artifacts(updated_at DESC);
```

Upserted by host-core in the same transaction as the `tool_execute` audit row
whenever Write/Edit (or a plugin tool declaring file effects) succeeds —
repeat edits update `op`/`updated_at`, keeping one row per file per session.
Writes into the session scratch directory (D114) are excluded: artifacts list
workspace deliverables only.

### 4.11 scheduled_tasks + task_runs — automations

Moves scheduled tasks out of Electron's `scheduled-tasks.json` (D002 fix) and
adds the run-history the Automations page needs (定时任务 / 运行记录 tabs).

```sql
CREATE TABLE scheduled_tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cadence     TEXT NOT NULL DEFAULT 'manual',  -- manual | hourly | interval | daily | weekly
  enabled     INTEGER NOT NULL DEFAULT 1,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',      -- mode, cron expr, model override, notify policy
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE task_runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, -- the run's transcript
  status     TEXT NOT NULL DEFAULT 'running',  -- running | completed | aborted | error
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX idx_task_runs ON task_runs(task_id, started_at DESC);
```

A run that spawns a session gets its transcript for free via `session_id`.
That transcript is identified as automation output by an `EXISTS` check against
`task_runs` that every session summary and search hit carries as `scheduledRun`.
The ownership is derived on read and never stored on the session row, so the
SessionList and session search hide the transcript while it has a run, and
deleting the task returns it to the ordinary lists instead of leaving it
unreachable (issue #1291).
`scheduled.listRuns` answers two shapes: one task's own history (`taskId`, at most
200 rows) and one newest run per task (`latestPerTask`, one row per task, never
combined with `taskId`). The task column reads the second shape. A global window
over `task_runs` can be filled by one busy task — retention keeps the last 100
runs *per task* — and would then report an idle task as never run, so the read
that feeds the column is per task rather than a shared window.
Retention keeps the newest 100 runs per task (`TASK_RUNS_KEEP`, applied on every
boot). Ownership is derived from those rows, so a pruned run takes two things
with it: the run leaves the task's history, and its session stops carrying
`scheduledRun`, which returns that transcript to the SessionList and to session
search. A task that runs faster than the kept window — an `interval` task from
five minutes up, an hourly task after roughly four days — reaches that boundary;
replacing the derived marker with a persistent origin is tracked with the rest
of issue #1291.
The task page also reads at most 200 runs per task, the bound
`scheduled.listRuns` enforces for a single task's history.
The existing JSON extension stores `schedule: {hour, minute, weekday}`,
`intervalMinutes` (5–1440; required by an `interval` cadence and read by no other
one, so a schedule that keeps the field keeps its value), `nextRunAt` (epoch
milliseconds), `workspacePath`, and `sessionMode` (`perRun` or `reuse`, absent
means `perRun`) for desktop automations.
Optional `weekdays` stores 1–7 unique integers in 0–6, overriding legacy
`weekday` for weekly schedules. Missing `weekdays` preserves the single-day
behavior. Invalid or empty selections are rejected before mutation. No table
migration is needed. Daily/weekly schedules use the host local timezone; hourly
and interval schedules count elapsed time from the moment they were armed:
hourly computes `nextRunAt = now + 3_600_000` and interval computes
`nextRunAt = now + intervalMinutes × 60_000`, both ignoring calendar fields.
An `interval` task whose schedule carries no `intervalMinutes` is refused rather
than saved unarmed. Absence of `schedule` leaves legacy tasks unarmed. No
physical schema change is made.
Task wire fields project `schedule`, RFC3339 `nextRunAt`, `workspacePath` and the
optional task-owned `permissionMode` plus paired `providerId`/`modelId` values.
These additive values stay in `config_json`; no physical migration is required.
Missing model fields retain run-time app-default resolution. Missing permission
keeps legacy behavior: Ask for automatic runs and inherited permission for Run now.
See [the automation ADR](../../adr/scheduled-desktop-automations.md) and
[ADR 0305](../../adr/0305-scheduled-task-execution-settings.md).

Tasks also persist optional `thinkingLevel` using the existing session values
(including `off` and `omit`). The full Composer model/reasoning picker and
controller are reused with a task-draft configuration callback. Both manual and
automatic runs apply the saved level. Missing or cleared levels retain the
legacy `off` behavior; no database migration is required.

Scheduled task `config_json.mode` was a durable operating-mode value *(historical — v25 migrates scheduled `mode`/`operatingMode` to `agentId`)*. There is
intentionally no physical `scheduled_tasks.mode` column. The v7→v8
and v9/v10→v11 migration paths map legacy `chat` values to `plan`; new scheduled
tasks default to the builtin `default`, and create/update/import normalize the same values.
The top-level wire `ScheduledTask.mode` is only a normalized projection of this
JSON value.
A scheduled or unattended run whose mode was a contract mode (Plan or Goal) was *(historical — Plan/Goal removed; no contract-mode runs exist)*
explicitly rejected before provider work, `.pi/<kind>/*.md` creation, approval,
or queue insertion with `PLAN_REQUIRES_INTERACTIVE_SESSION` — one shared code
for both kinds. It cannot display an approval card or auto-approve a proposal in
the background. The user must explicitly switch the task/session to Agent before
an unattended run can execute.

### 4.12 secrets_meta

Registry of which secrets exist (blob files are sha256-named and otherwise
unenumerable). `owner_kind/owner_id` generalizes v1's provider-only column for
future plugin/MCP secrets.

```sql
CREATE TABLE secrets_meta (
  secret_ref TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL DEFAULT 'provider',
  owner_id   TEXT,
  kind       TEXT NOT NULL DEFAULT 'api_key',
  backend    TEXT NOT NULL,                -- file_fallback (safe_storage reserved)
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
```

Secret *values* never enter the DB (D028/D031). The shipped backend is the
host-core file store: AES-256-GCM ciphertexts under `secrets/`, keyed by a
machine key that host-core generates once and keeps beside them as
`secrets/.machine-key` (owner-only file mode). host-core records
`file_fallback` for every write; the `safe_storage` value is reserved for an
OS keychain backend that neither host-core nor Electron main implements today,
so a same-user process that can read the data directory can also decrypt the
secrets.

### 4.13 audit_log

Append-only; now indexed and prunable. Integer autoincrement PK replaces v1's
random uuids (cheaper inserts, natural order).

```sql
CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,              -- tool_execute | tool_denied | …
  session_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);
CREATE INDEX idx_audit_session ON audit_log(session_id, ts)
  WHERE session_id IS NOT NULL;
```

### 4.14 notifications — durable local inbox (D117)

One row records one terminal agent-turn outcome that was not already visible in
the focused current chat. It stores structured source data only; renderer and
Electron derive localized title/body strings at the presentation boundary.

```sql
CREATE TABLE notifications (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL
                  CHECK (kind IN ('task.completed', 'task.failed')),
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  session_title TEXT NOT NULL,              -- snapshot at terminal transition
  turn_id       TEXT NOT NULL UNIQUE,       -- exactly one inbox row per turn
  error_code    TEXT,                       -- populated for task.failed when known
  created_at    INTEGER NOT NULL,
  read_at       INTEGER
);
CREATE INDEX idx_notifications_created
  ON notifications(created_at DESC);
CREATE INDEX idx_notifications_unread
  ON notifications(created_at DESC) WHERE read_at IS NULL;
```

- `session.endTurn` always updates the turn and, when `createNotification` is
  true, inserts `task.completed` for `completed` or `task.failed` for `error`
  in the **same transaction**. Electron passes false only when the main window
  is visible/focused and that exact session is the current chat. `aborted`
  never inserts a row.
- Repeating a terminal update cannot duplicate a notification because
  `turn_id` is unique. The RPC result includes the record only when this call
  inserted it; otherwise the `notification` field is omitted.
- `session_title` is the stable session-name snapshot at notification creation,
  not a localized notification title/body. An empty title remains valid and
  receives a localized “Untitled task” fallback only at presentation time.
- No title/body prose is stored. Permission requests, scheduled reminders,
  plugin notices, and aborted turns are not notification sources.
- After an insert, the same transaction prunes all but the newest 200 rows by
  `(created_at DESC, id DESC)`. This is a global cap; session deletion also
  cascades its rows.
- Mark-read updates are idempotent (`read_at` changes only from null), mark all
  read is one indexed update, and clear deletes notification rows only. None of
  these operations changes sessions, turns, or transcripts.

### Dropped from v1

| v1 table | v2 home |
|---|---|
| `meta` | `PRAGMA user_version` |
| `settings` | `kv(ns='app')` |
| `workspace` (singleton) | `projects` + `kv(app, currentProjectId)` |
| `plugins` (dead code) | `plugins/registry.json` stays authoritative (spec 07-11); plugin *settings* → `kv(ns='plugin:<id>')` |
| `provider_models` (dead code) | `models` |

## 5. Write paths (consistency)

Persistence points follow [10-session-state-machine](10-session-state-machine.md) §4;
streaming deltas never touch storage. Message writes are two steps in a fixed
order — **transcript file first, index transaction second** (§2.1): the file
is the source of truth, the index is derived and self-healing.

| event | file step | index/DB transaction |
|---|---|---|
| prompt accepted | append user message line | `last_seq` alloc (RETURNING) + index row + touch `sessions.updated_at`; then insert `turns(running)` |
| assistant/tool message end | append message line; remove the in-flight checkpoint when its id matches | validate optional `turnId` belongs to this session; if stale/missing, keep the message with a null turn link and emit a warning; otherwise insert the index row and touch session |
| stale-turn outbox replay after an index failure | update all existing transcript lines for the message id to the latest snapshot; do not append another line — except a `Task` row whose stored line already carries an accepted snapshot overlay: the replay record is stale evidence beside a settlement that may live only in its sidecar entry (pure-discard ownership, §4.7b), so the repair writes no transcript line and forgets no entry, and the effective row reseats below. Rows without an overlay keep the replay repair | rebuild deduplicated message rows and `last_seq` from transcript order in one transaction, preserving only valid same-session turn links; FTS triggers stay synchronized. The rebuild indexes the effective (overlaid) rows, so a repaired `Task` settlement becomes the indexed row without folding the sidecar entry away |
| streaming reply checkpoint (`session.saveInflightMessage`, D299) | atomically replace `<id>.inflight.json`; no-op for an empty message or an id already indexed | — |
| context checkpoint (`session.appendCompaction`) | append of the typed checkpoint line only when it carries a capture-time `source` (a source-less append is refused `CONFLICT`, writes nothing, and the Host never invents one — ADR 0365): recompute the logical prefix digest through the boundary and require the checkpoint in force there to still be `baseCheckpointId`; messages appended after the boundary are allowed, a changed covered prefix or checkpoint in force is refused (`CONFLICT`, nothing written). Pre-existing source-less lines are isolated, never served and never erased or migrated on open/upgrade (the raw history stays fully usable); their dependents fall with them. The host stamps `throughCoord` on the filed record and returns it (`{ok:true, compaction}`); when the record carries a distinct `logicalThroughMessageId` (a busy rebuild's frozen cut), the host likewise stamps and reprojects `logicalThroughCoord` / `logicalThroughPosition` from that id — never from caller-supplied values — while `throughMessageId`, `throughCoord`/`throughPosition`, and `source` keep their physical filing meaning | — (checkpoint is not searchable transcript content) |
| tool succeeded (Write/Edit) | — | upsert `artifacts` + `audit_log` row, same tx as result persistence |
| turn terminal via `session.endTurn` | `completed`/`error`: remove the in-flight checkpoint only when its id is already indexed; otherwise leave it for the outbox or boot (D327). `recoverInflight`: append the leftover as `complete` when the turn is `completed`, otherwise as `aborted`, when its final row never landed | update `turns`; for completed/error insert one notification and prune to 200 in the same tx; aborted inserts none; a promoted checkpoint gets an index row under the turn |
| plan/goal submission *(historical — removed)* | host writes the exact Markdown bytes to a new unique `<workspaceRoot>/.pi/<kind>/*.md` file | insert one `plan_approvals(pending)` row with the kind, structured title/question, artifact path/hash/size, and expiry before emitting the approval request |
| plan/goal approval *(historical — removed)* | verify the immutable artifact path/hash/size | atomically resolve `plan_approvals`, update `sessions.mode` and explicit `permission_mode`, and set `execution_state = 'queued'`; reject/expiry stay in the contract mode |
| transcript truncate / retry / edit (`session.truncateFrom`) | host-owned suffix cut: abort leftover running turn (settled by abort, not refused — no running-turn guard; protected-collaboration guard on the first discarded message only), archive discarded regenerate tail (refresh stamped variant or mint inactive), journaled atomic prefix rewrite (publication intent durable before the rename, `synchronous=FULL` index commit before the intent is unlinked — ADR 0366); preserve only a checkpoint whose boundary remains | single tx via `replace_messages`: delete index rows, bulk reinsert carrying each surviving message's known exact owning `turn_id` (unknown stays unknown), reset `last_seq`; drop inflight checkpoint |
| unanswered smart Stop (`session.replaceMessages`) | atomic transcript rewrite (temp + rename); preserve only a checkpoint whose boundary remains | single tx: delete index rows, bulk reinsert carrying each surviving message's owning `turn_id`, reset `last_seq`; smart Stop keeps its structured composer snapshot only in renderer memory |
| message delete by id (`session.deleteMessages` ids-only legacy, D673; `session.deleteMessagesScoped` scoped, ADR 0349) | host-owned delete: resolve the target from the canonical transcript (the RPC entry may prepare off-lock, below; direct host-core calls keep the locked path). The desktop routes omitted scope to the ids-only `session.deleteMessages` (a user target removes its turn through the row before the next independent top-level user, with hidden child/nested user rows and same-turn steering user rows staying inside the turn; any other role itself only) and explicit scope to `session.deleteMessagesScoped`, which requires a valid `scope` — `"turn"` selects the target's owning turn and drops its stored regenerate variants too, `"after"` keeps the anchor turn and selects every following row including a different-turn orphan tail, `"revision"` requires a matching `expectedRevision` and selects only that variant's branch and its suffix; scoped anchors must be independent top-level user messages; refuse the whole operation with `PERMISSION_DENIED` when any selected or dropped variant row carries a protected collaboration `session_message`, and with `CONFLICT` when a scoped discard drops a running-turn-owned row, then atomic transcript rewrite (temp + rename) that, for an explicit `"turn"` / `"after"` cut, retires every regenerate family the cut drops in the same index transaction as the kept-row update (its `message_revisions` rows are deleted there, so no dropped variant can be paged back); the legacy ids-only delete keeps its archive protocol and stores dropped families; preserve only a checkpoint whose boundary remains | Explicit `"turn"` / `"after"` cuts first try a validated in-place index update in one transaction: when stored rows are exactly the survivors plus the discarded ids in transcript order with contiguous `seq` `0..n`, unique non-overlapping ids, the discarded ids as one contiguous range, and every survivor's `role`, `tool_name`, `is_error`, `text`, `created_at`, and `streaming` matching the projection of the surviving records and each survivor's `seq` shift monotonic non-decreasing, only the obsolete range is deleted (its AFTER DELETE trigger removes its FTS rows) and suffix survivors are resequenced with seq-only updates in ascending order, never `UPDATE OF text`, so kept rows are not deleted, reinserted, or re-tokenized into FTS and their `mid` and `turn_id` stay in place; the same transaction deletes retired families' `message_revisions` rows and resets `last_seq`. Any failed check (missing, extra, duplicate, reordered, gapped, non-contiguous, or drifted rows) mutates nothing and falls back to the existing full reseat against the already-rewritten file: delete all index rows, bulk reinsert carrying each surviving message's owning `turn_id`, delete retired families, reset `last_seq`. Legacy ids-only deletes keep the full reseat. `"revision"` deletes keep the full live/branch materialization on the locked path (no revision splice), but their index commit may reseat only the suffix: inside the same transaction as the family update, when the unchanged prefix is identical in the live and combined messages (full-record equality), ids are duplicate-free on both sides, and the stored rows for that prefix match the projected columns (`role`, `tool_name`, `is_error`, `text`, `created_at`, `streaming`) at contiguous seqs, only rows at `seq >= prefix` are deleted (FTS triggers clear their rows) and the combined suffix is inserted; any mismatch — drift, snapshot/live materialization divergence, duplicates — falls back to the full reseat in that transaction; no transcript snapshot crosses JSON-RPC; no schema change; an old host rejects the unknown scoped method without touching data. Eligible `"turn"`/`\"after\"` cuts (and survivor-empty `"revision"` cuts) additionally splice the owner file: when the discarded ids are one child-free contiguous range, pack coverage over every referenced generation is exact, every retained frame passes hash plus strict shape/column decode (hash-valid malformed frames are rejected exactly as full deserialization rejects them) — or, on the ordinary explicit `"turn"`/`"after"` paths only, an aggregate retained proof covers the retained set: a proof is established either by the rewrite funnel publishing the transcript (each frame serialized from the record being published, its index columns projected from that same record) or by a strict explicit `"turn"`/`"after"` preparation — no ordinary read path seeds a proof. When no proof hits on such a cut, the preparation verifies every retained frame (hash plus strict shape/column decode) under the exact source key captured before that verification (owner identity/length/mtime plus every pack generation stamp); once the end-of-preparation source-stamp recheck passes, the verified digests are established in memory only under that original key `store_digest_with_captured_key` (off-lock preparation never publishes durably, so a commit that never lands leaves no sidecar behind); durable publication happens only on the locked splice commit after its rename succeeds, re-registering the same digests under the post-rename source key, or in the locked rewrite funnel. Each registration happens only when a re-capture still equals the key captured before the work it vouches for; the full owner-inclusive key remains the planting fence, while a hit — memory or durable — requires the exact current pack generation stamps for the same session/data directory and the ordered packed-ref digest over `(id, gen, off, len, pay)` plus call/tool/lineage/hint metadata in physical order to still match, with the stored-row columns digest revalidated by the caller before commit (inline survivors are compared row by row in the same pass); the owner stamp is deliberately not part of the reusable evidence, so owner-only appends (inline/checkpoint rows, e.g. repeated `appendCompaction` writes) carry a proof over a restart instead of defeating it — the splice's own full owner+packs+snapshot operation stamp, rechecked at preparation end and at commit together with pack coverage, checkpoint restamp identity, and ownership, still fences the operation itself. The proof stores digests only — no frame bodies, no child-history copies, bounded in entry count and in aggregate evidence — and a planted proof is also persisted as a versioned, self-checked schema-2 sidecar (`<session_id>.retained-proof.json`, atomically replaced) holding only the session id, the pack generation stamps, the packed/columns digests, and an unkeyed checksum over them — no owner stamp, no paths: disposable derived state, never a message fact, dropped with its session (sidecar and publication temps), and admitted only through the same pack-stamp plus packed-digest fence (valid self-check, stored packs exactly the current packs, current ordered refs hashing to the stored packed digest) as a memory hit, subject to the caller's stored-columns revalidation; any missing, stale, oversized, corrupt, wrong-schema (including schema 1), self-check-failing, or mismatched proof (memory or durable) takes the original strict per-frame verification unchanged. Schema-1 sidecars are never migrated or seeded into schema 2 (no conversion on load, startup, or ordinary read); the strict path runs until the next durable publication — the locked splice commit after its rename succeeds, or the locked rewrite funnel — rewrites the sidecar as schema 2 (off-lock preparation alone never publishes), and re-publishing identical schema-2 evidence does not rewrite the sidecar; a missing, proven-less legacy, or schema-1 durable state still pays the strict first validation. The self-check is an unkeyed checksum, not a MAC or signature: it catches corruption and single-field edits that do not recompute it, but a local writer who recomputes it is inside the same trusted local boundary as the transcript files; even a self-check-valid sidecar grants nothing beyond the fences above, and retained frame bodies are hash/shape-verified only at plant time, on the strict fallback, and on true reads. The accepted visibility boundary of a proof hit is narrow and explicit: a body-only in-place corruption of an unrelated retained frame that preserves its length, reference, and file stamp is not detected by the splice, which neither serves nor alters that body; the row still fails closed when it is truly read, resumed, or materialized, so for that unrelated sub-history corruption visibility moves from splice time to that later true access. This is not tamper protection and not a zero-read guarantee for any other path: reference tampering (identity or call/tool/lineage/hint metadata), pack-stamp movement, and repacking move the packs or digest and miss to strict verification, while owner-only appends deliberately do not defeat the reusable proof (the operation stamp above still fences any splice in flight); a packed `Task` row is never proven overlay-irrelevant from layout/ref agreement alone; and stored survivor columns matching that projection (frame-derived on the strict path — per-row, or, for an eligible explicit scoped preparation that folded both digests during its sole strict pass, digest-checked against those same-pass frame-derived digests with no packed columns map retained, the stored rows streamed one at a time and a stored packed `is_error` outside 0/1 refused as drift on every digest path — proof-digest-checked on a hit) is still required, a snapshot overlay over a retained `Task` row is proven safe for preservation only when it is producer-shaped (only the changed tool-call block's `result`/`text` differ, including keys the snapshot producer may gain), the rewrite plan's replacement equals the live overlay, and the retained row is inline — on this pure-discard path the splice leaves the retained inline raw launch bytes and the existing accepted exact-`(callId, delegationId)` overlay unchanged, with no fold into the owner file and no opportunistic sidecar prune, so the settled report is neither duplicated nor rewritten and effective readers keep applying the preserved overlay; discarded launches keep their sidecar entries, and a changed packed retained `Task` row, a non-producer overlay, or plan/overlay divergence makes the splice ineligible — no retained compaction anchors into the discard, and compaction restamp identity is byte-for-byte, only the discarded physical lines are removed and retained `child_ref` lines/packs are neither deserialized nor repacked; any failed predicate mutates nothing and falls back to the atomic rewrite above. RPC preparation for `"turn"`/`"after"` runs off-lock under per-session-then-shared admission with the request deadline: owned guard facts and an exact source stamp (owner identity/length/mtime, every pack generation, snapshot sidecar) are captured first, commit reruns the DB guards and rechecks the stamp under the session write lock, and a moved source retries or falls back locked — never a stale publish, never AppState reacquired under the session write lock. A nonempty Task snapshot sidecar is decided by the splice proof itself, never by blanket exclusion for `"turn"`/`"after"` (survivor-empty `"revision"` keeps its exclusion): a producer-shaped overlay over a retained inline `Task` launch is preserved in place on this pure-discard path — the raw launch bytes and the existing accepted exact-`(callId, delegationId)` overlay entry both stay unchanged, with no fold into the owner and no opportunistic prune, and effective readers apply the preserved overlay — a discarded launch's entry is retained for revision resurrection, and any other overlay shape declines the proof and instead materializes/repacks off-lock with the overlay applied through the full rewrite funnel, which still folds effective kept snapshots and prunes decided entries (as do legacy and fallback rewrites; a required single-message edit forgets its entry, and session deletion expunges the sidecar). The retained proof widens nothing else: `session.deleteTailFrom` splices and legacy ids-only deletes always take strict per-frame verification, and a survivor-empty `"revision"` splice keeps its blanket sidecar exclusion above and, with no sidecar, still verifies every retained frame strictly (no proof hit), exactly like the tail; in the declined case the overlay-applied materialization publishes through the stamp-guarded rewrite funnel and reseats in a detached watcher, falling back locked when a regenerate family is dropped. Authorization is effective, not raw: the locked light guard reads un-overlaid rows, so a discard-guard refusal resting on raw metadata (such as `sessionMessage` presence) defers to the full overlaid guard whenever a sidecar exists — the full guard re-runs identically over effective rows — while the off-lock prepared path reaches commit only for overlays proven safe to preserve in place and otherwise falls through to that same overlaid authorization. The captured source stamp covers the sidecar (owner identity/length/mtime, every pack generation, snapshot sidecar) and is rechecked at the end of preparation and again under the session write lock at commit, so a sidecar moving during preparation yields a retry or fallback, never a stale publish. The off-lock full path reads and repacks by design and makes no zero-parse/read claim; only the splice asserts zero retained deserializations — and a proof-hit splice additionally reads no retained frame body at all — (test-only `pack_bytes_read`/`pack_frames_read`/`pack_record_deserializes` counters); this is not a zero-read claim for the strict fallback, the off-lock full path, or any true read, which verify the frames they touch |
| unanswered smart Stop physical tail cut (`session.deleteTailFrom`) | host-owned byte cut: resolve the first withdrawn row's physical offset from the transcript layout, journal the scoped-delete intent, truncate the file in place (`set_len` + `sync_all`), and invalidate the layout cache; refuse `NOT_FOUND` for an unknown anchor and `CONFLICT` when the tail carries a compaction, a source-bearing checkpoint depends on a deleted row, a snapshot overlay changes a tail row, or an inflight checkpoint exists | single tx: delete the tail's index rows by physical id (the `messages_fts` AFTER DELETE trigger clears trigram rows), recount surviving rows into `last_seq`, touch `sessions.updated_at`; cost is independent of the surviving prefix, and smart Stop falls back to the `session.replaceMessages` rewrite on refusal. When the tail is child-free it may splice instead of truncating only under the same retained-frame predicates as the scoped strict splice (whole-file layout, exact pack coverage, hash+shape verification — the tail never reuses the aggregate retained proof reserved for explicit scoped `"turn"`/`"after"`, byte-identical compaction restamp, stamp rechecked under the session write lock at commit); otherwise the byte cut above stands. RPC tail preparation also runs off-lock under the same admission/stamp/retry contract |

| session fork (`session.fork`) | write a new transcript with remapped message/tool-call ids; drop a proven (source-bearing) checkpoint together with every proven record based on it — the child's remapped prefix cannot be re-proven without minting a proof for history the summary never saw; a source-less checkpoint likewise never serves in the child (isolated, ADR 0365), whatever lines the fork physically copies | single tx: clone session configuration, insert child index rows, set `last_seq`; remove child file on failure |
| regenerate branch save | append revision line (with `revisionIndex`: a refresh line for that existing variant) | index row with `message_count` (+ `is_active` flip); a refresh only updates `message_count` |
| turn-completion branch archive (`session.saveActiveRevision`) | append a `revision_live` reference line — the branch is still live, so its payload is the transcript — then rewrite only the root user's transcript line for the pager stamp | index row with `message_count` (+ `is_active` flip); index rows for other messages untouched |
| revision switch | append a full `revision` line for the live branch's own variant (it is about to leave the transcript, so its reference is materialized), read the target branch, journaled atomic transcript rewrite (publication intent durable before the rename, `synchronous=FULL` index commit on either reseat branch before the intent is unlinked — ADR 0366; no scoped-discard guard is claimed for the switch) keeping checkpoints whose anchors survive | flip `is_active` and reseat index rows carrying each surviving message's known exact owning `turn_id` (known target links retained exactly, never silently nulled or re-derived from the payload alone; unknown/partial archived ownership stays unknown and is not auto-rejected), reset `last_seq`; when the unchanged prefix verifies inside the same transaction exactly as for a `"revision"` delete (live/combined record equality, duplicate-free ids, stored columns matching the projection at contiguous seqs), only the suffix rows are deleted and reinserted — any mismatch keeps the full reseat; both branches commit under the scoped `FULL` barrier |
| import | write transcript file | one tx per session: session row + index rows; on failure the file is removed |
| session delete | remove both session files after row delete | `DELETE FROM sessions` (cascades); Electron main drops that session's outbox entries (D318) |
| project delete (`projects.remove`) | remove each owned session's files after its row delete | one tx per session (`DELETE FROM sessions`, cascades) plus the project row and its `projectMemory` kv entry; the project folder on disk is never touched |
| orphaned session restore (boot / `session.appendMessage`, D318) | leave the live JSONL in place | reinsert the missing `sessions` row and rebuild index rows from the file; if the file is also gone, append inserts a stub row under the existing id so the outbox can drain |

**Scoped-delete crash window (ordinary `turn`/`after`, §2.1).** The
message-delete row above carries a durable intent journal for
ordinary explicit `turn`/`after` cuts: the small schema-2,
self-checked intent (pre/post stamps and ordered-identity
digests/counts, scoped discarded ids with positions, exact retired
roots — never a whole survivor list) is durable before the
transcript publish, an over-bound payload errors before publish
rather than falling back silently, intent-carrying publish paths
(splice and full rewrite funnel alike) checked-sync on Unix, the
index transaction commits second under a scoped
`synchronous=FULL` commit with the prior mode restored exactly
afterward (no global WAL checkpoint), and the intent is unlinked
only after that commit is durable. Replay
is idempotent, preserves newer appends, DB-only turn/revision links
and survivor streaming state on the by-id path, and always yields to
the current file as authority; a stale plan is never applied to
drifted state. No entrypoint in that set — history/indexed reads,
legacy search, search-context, appends, further deletes,
revision/history writes, or inflight recovery — serves or mutates
on a stale index while an intent is pending or its session is
fenced. Revision-only nonempty variant deletions are not fully
journaled; the locked tail publishes are journaled on every
branch, including the plain `set_len` truncation (intent written
before the file is touched); revision switches
(`session.activateRevision`) and regenerate truncates
(`session.truncateFrom`) are journaled the same way (ADR 0366): the
intent binds the exact target branch/cut beside full-record and
separate compaction content chains, pre/post id digests, and stamps,
known target `turn_id` links are retained exactly while
unknown/partial ownership stays unknown, replay is
forward-if-published / old-if-not / fenced-on-ambiguity (equal ids,
counts, or metadata never guess a branch, and missing evidence takes
no blind-reseat fallback; an unsupported sibling intent fences rather
than being ignored), planned archives are appended only after the
checked publish (append-once: repeated replay appends nothing;
oversize payloads verified from the stage blob before any write)
and the abort,
archive DB changes, reseat, and active flip ride the one FULL
transaction with synced archive files in place first, so no
mint/refresh or abort effect leaks past an unpublished outcome, per-
operation guards stay as in §2.1 (truncate: first-discarded-row
protected guard only, running turn aborted not refused; activate: no
scoped-discard guard; `"revision"` variant deletion a separate,
unjournaled scope), and checked namespace sync plus the scoped
`synchronous=FULL` commit — on both activation reseat branches — and
the same pending/fenced entrypoint gates, explicitly including
`list_message_revisions` and `session_context_state`, apply as for
ordinary deletes (Windows: process/app-crash coverage only, no
power-loss namespace guarantee); no other write is made
transactional by this mechanism, and there is no protocol, schema,
or `PRAGMA user_version` change.

Rules: user message durable (fsync'd file line) before the turn starts;
assistant/tool lines durable at their end events; the streaming assistant
reply is additionally checkpointed at most every 1.5 s (D299), and the
finished `message_end` snapshot is checkpointed before the outbox append
(D327), so a quit or crash mid-turn loses at most the last checkpoint
interval of the in-flight reply plus any tool rows still running. The boot
sweep promotes a leftover checkpoint whose final row never landed: as
`complete` when the turn already completed, otherwise as `aborted` under an
`aborted` turn. `completed`/`error` endTurn does not delete an unindexed
checkpoint. A user Stop does not touch the checkpoint, because the runtime's
own aborted final row is still on its way and removes it on arrival.
Electron handshake awaits the outbox drain before a cold `session.get`.
A delegation-scoped `session/get` first waits for a session fence: the appends
that session already had queued are written, and the drain stops at that
snapshot instead of following the queue's tail, so a chain the renderer already
draws a `Task` card for is not answered as missing while its durable rows are
still queued. The fence reports a paused or quarantined append instead of hiding
it; `main` and unscoped reads do not wait.
A new prompt's admission is fenced the same way, because its user row does not
travel through the queue: `agent/prompt` waits for this session's
already-queued appends to reach a final disposition at two checkpoints — a
preflight before the turn row exists, and an admission check immediately
before the direct user-row append. The preflight refuses a backlog that is
already visible without opening a turn. The admission check covers an older
turn that queues its last row while this prompt awaits launch setup and
`session.beginTurn`: a successful beginTurn means the host settled that older
turn, so a row queued by then is its tail and is written ahead of the user row.
A paused drain or a remaining append refuses the prompt with
`PERSISTENCE_BACKLOG` (retryable): the preflight refusal leaves no turn behind,
and the admission refusal closes the turn it opened and writes no user row.

A transcript mutation is fenced by the same session scope. A message deletion,
a transcript replacement (`session/replaceMessages`) and the turn-end
regenerate archive wait for the appends that session already had queued before
the host reads or rewrites its transcript; the fence reports a paused or
quarantined append instead of hiding it, and the deletion or replacement still
proceeds because it removes those rows either way. The edit/retry
`session/truncateFrom` boundary keeps the whole-queue drain: its cut runs after
an abort whose discarded-branch rows are enqueued by the abort's own terminal
events, so a session snapshot can be satisfied before such a row exists and the
drop that follows the cut would discard it.
A quarantined append refuses it once with `PERSISTENCE_QUARANTINED` and the
retry proceeds without the lost row. The fence is session-scoped: an
unrelated conversation's backlog neither blocks nor extends the prompt. This
closes the normal reply race (a settled turn's `message_end`); it does not
order every background stream against a prompt — rows enqueued after the
admission checkpoint (a late `tool_end` of an already-settled turn) are still
archived in arrival order and are not dropped.
Renderer-side Stop never rewrites a transcript that has a
started reply (spec 01 §5.3); its only rewrite is the undo of an unanswered
prompt, computed from the full durable transcript merged with the live rows.
A checkpoint is installed into the live runtime only after its append succeeds;
therefore a failed/crashed checkpoint write leaves the previous full context or
previous checkpoint authoritative rather than creating a memory-only state.
An append failure after the file write leaves the transcript authoritative while
its derived index is repaired by the next rewrite or by replaying an unindexed
outbox message with a stale turn reference; repeated ids are deduped keep-last.
That repair is overlay-aware: when the stored `Task` line already carries an
accepted snapshot overlay, the replay is stale evidence beside a settlement
that may live only in the sidecar entry, so the repair skips the transcript
line rewrite (which would forget that entry) entirely and only reseats the
index from the effective row; rows without an overlay keep the replay repair
above.

The renderer never needs the whole JSONL file to open a session. Its
`session.get` request may specify a zero-based exclusive `messageBefore`, a
positive `messageLimit`, and a positive `contentLimit`. Host-core returns only
that message window and applies the content cap only to the derived `UiMessage`
projection. The full transcript remains lossless on disk and the sidecar's
uncapped `session.get` path is unchanged for model context, edits, revisions,
and other host-owned mutations. The renderer opens with the newest window and
requests older windows on demand; the response's `messageStart` and
`hasMoreBefore` fields support backward paging. Search navigation additionally
uses `messageAround` to center a bounded original-message window on a stable ID,
plus exclusive physical `messageEnd` and `hasMoreAfter` for forward paging. Only
the explicitly selected user/assistant text bypasses the display cap. The
retained pane owns that reading window separately from live/model caches;
missing targets never fall back to a different message (ADR session-content-search).
A nested target additionally resolves its owning Task by tool-call ID and returns
that latest capped projection as `navigationParent`, without adding a physical
line to the bounded page. This is derived read-only context, not a new persisted
relationship or index. The renderer's unified reading view is shared by ordinary
history and search; it never becomes canonical mutation or model input.

A bounded window is served through a per-session **transcript layout**: the byte
offset of every message and compaction line, plus the file identity and complete
prefix length those offsets describe. Serving a window seeks to its first
selected line instead of parsing the history in front of it, so the common
cached read is proportional to the requested page. Consequences:

- The layout is derived data, cached in memory and, when reliable file identity
  is available, in the sibling `<sessionId>.jsonl.layout` file. Unix uses the
  device and inode; Windows uses the volume serial number and file ID. If the
  filesystem cannot provide a reliable identity, the host skips the disk cache
  and scans the transcript normally.
- The in-memory layout cache is bounded (`LAYOUT_CACHE_MAX_ENTRIES`,
  `LAYOUT_CACHE_MAX_ESTIMATED_BYTES` in `crates/host-core/src/transcripts/layout.rs`):
  at most 128 resident session layouts and an estimated 64 MiB across
  them, where an entry's estimate charges every owned allocation's
  capacity (offsets, ownership/announce/anchor/coordinate vectors,
  both coord-walk tables including the stamp-to-coordinate run table,
  the `Vec` storage of the pooled parent ids and Task rows -- element
  size covering every inline header and `Option<String>` field -- and
  each such string's heap capacity charged separately, never twice)
  plus a reserve for the lazy canonical-ranks allocation a first
  canonical read may grow. Publishing an append reuses the previous
  resident charge plus only the capacity deltas and newly appended
  strings (O(appended ids), against the O(1) pre-budget publish and
  an O(parent ids + Task rows) full re-estimate); the full estimate
  runs only for cold, rebuilt, or non-append publications. Recency is
  a per-slot tick stamped on claim and publish, so a
  hot hit is O(1) and never scans the cache; LRU eviction runs only
  when a publish inserts, drops the cache's hold on the evicted
  snapshot (held readers keep their snapshot, and the disk cache is
  untouched, so the next read revalidates from disk/tail scan), and
  never evicts a placeholder slot an append is still refreshing. An
  evicted slot becomes a tombstone (fresh token, no layout, no
  charge) rather than disappearing, so a publisher that observed the
  slot vacant before a fresher insert cannot refill it after the
  eviction, while a fresh observer claims the tombstone by its new
  token; tombstones share the entry budget and the oldest are
  reclaimed under entry pressure, so a vacant publisher delayed past
  reclamation can refill -- accepted to avoid unbounded per-key
  tombstone state, and safe because identity and file length still
  gate every read. An
  entry whose own estimate exceeds the byte budget is admitted alone
  (every other resident entry evicted) rather than never cached, so
  one hot oversize session keeps hot hits instead of rescanning on
  every read; alternating between several oversize sessions still
  rescans per read, but never holds more than one oversize entry at a
  time.
- The disk cache has an explicit format version and validates its identity,
  checksum, counts, globally increasing in-range offsets, and the complete-line
  prefix before reuse. Missing, old, unknown, corrupt, or mismatched caches are
  ignored and rebuilt from the JSONL source. Cache read/write failures are
  diagnostic only and do not make the session unreadable.
- The current cache format version also carries each row's owning
  `parentToolCallId` (a deduplicated call-id pool plus one index per message
  line), the physical indexes of top-level rows, and every `Task` tool row with
  its `callId`, `delegationId`, and raw `Task(resume)` argument. A scoped read
  therefore resolves the main selection and a delegation chain without parsing
  message bodies, and a cache written by the previous version is ignored and
  rebuilt rather than trusted under a new set of fields.
- A matching identity and complete prefix permits append-only incremental
  scanning. A transcript rewrite invalidates both in-memory and disk layouts
  only after its atomic replacement succeeds; delete also removes both. Cache
  invalidation stays in transcript rewrite/delete ownership, not the generic
  atomic-swap helper used by unrelated files.
- A point read that finds an invalid indexed line boundary drops both cache
  layers, scans the complete transcript without consulting the disk cache, and
  retries once with message counts, page ranges, and message location recomputed
  from the rebuilt layout. A real JSON, UTF-8, or I/O error from that complete
  scan remains an error; the transcript is never rewritten or repaired by
  replacing bytes or skipping messages.
- New cache files use a nonnumeric version header that older parsers safely
  reject and rebuild. Downgrading to an older app preserves the transcript and
  database, though that app's own cache defect may recur. No database or
  transcript migration is involved.
- A torn trailing line (crash mid-append) is excluded from both the offsets and
  `file_len`, so a later refresh picks it up once the writer completes it.
- Line classification reads the `type` discriminator with a single depth-aware
  scan, never by parsing the line into a value. Only a **top-level** `type` key
  decides the kind: tool results and checkpoint details are open-ended JSON and
  may nest an object whose own `type` names a line kind. `type` is written
  **first** on every new line so the scan usually stops at the first key, and
  lines written before that ordering carry it after their payload and are read
  by the same scan.
- Window offsets are **physical message-line positions**, the same space the
  layout counts in. They are never clamped against the session index counter
  (`last_seq`), which is a deduplicated logical count: a file line whose index
  commit never landed leaves the counter permanently behind the file, and
  clamping to it cut the newest messages out of the tail.
- The compaction chain is always returned whole with any window, because the
  newest checkpoint drives model context regardless of which messages are
  visible.

A regenerate or edit-resend names its cut by **message identity**, not by a
count. The renderer holds a bounded, deduplicated, display-filtered view, so an
index into it is not a transcript position; the host resolves the named message
against its own transcript and rejects a boundary it cannot find rather than
truncating at a guessed position.

## 6. Performance notes

- Single writer + WAL: readers never block; no lock contention by design.
- All timestamps INTEGER Unix ms — smaller rows, integer compares, index-friendly.
- Hot queries and their indexes:
  - renderer transcript open → one sequential streaming read of the JSONL file
    for the requested window; only the bounded page and capped display values
    cross the host/Electron/renderer boundary
  - full transcript consumers → one sequential read of
    `sessions/<id>.jsonl` (no DB), retained for sidecar context and mutations
  - session list → `idx_sessions_updated_id(updated_at DESC, id DESC)`
  - group-by-project → `idx_sessions_project`
  - badges/cost rollup → `idx_turns_session` (latest turn per session)
  - global token history → `idx_turns_ended_at` (completed turns by end time)
  - artifacts by session → PK; global recent artifacts → `idx_artifacts_time`
  - run history → `idx_task_runs`
  - audit forensics/pruning → `idx_audit_session` / `idx_audit_ts`
  - notification inbox → `idx_notifications_created`; unread filter/count →
    `idx_notifications_unread`
- O(1) `seq` allocation; no `MAX()+1` scans anywhere.
- `prepare_cached` on all statements; batch inserts inside one tx (import,
  replace).
- JSON columns are read blind on hot paths (shipped to the renderer as-is);
  anything filtered or summed is a promoted column by rule.

## 7. Versioning, v7 reset, and migration history (through v28)

- `PRAGMA user_version` stays the schema authority; future structural changes
  add ordered Rust migration fns again, each in one transaction, with a
  `pi.sqlite.v<n>.bak` copy before destructive steps.
- **v7 is a breaking reset (D119), not a migration.** Opening a database with
  `user_version` 1–6 WAL-checkpoints it, renames it to `pi.sqlite.v6.bak`
  (removing stale `-wal`/`-shm` siblings), and bootstraps a fresh v7 file.
  Sessions, providers, and settings from the old file are not carried over;
  the archive remains for manual recovery. All pre-v7 migration code
  (v1 `settings.sqlite` import, v2→v6 chain) is deleted.
- Fresh installs run the current DDL directly and are stamped schema v28.
- **Schema v7 first reaches v8, then uses the guarded path.** The v7→v8
  migration is followed by the same guarded v8→v15 migration; schema-v9 and
  schema-v10 databases take the same guarded path and receive an exact readable
  `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak` before destructive work.
- **The historical v8-to-v11 core migration is in-place and transactional.** Before migration,
  host-core checkpoints the WAL, then creates the exact readable
  `pi.sqlite.v8.bak`; both happen before destructive work. Within one atomic
  transaction it:
  1. validates every `sessions.mode` value and maps `chat` to `plan`;
  2. parses the structured app settings value and maps its top-level
     `defaultMode: "chat"` to `"plan"`;
  3. parses each scheduled task's `config_json` and maps its top-level stored
     `mode: "chat"` to `"plan"`, leaving nested extension modes untouched;
  4. preserves/migrates the existing `plan_approvals` table and adds its
     artifact and execution fields/indexes;
  5. preserves transcripts, turns, revisions, projects, permissions, grants,
     providers, and scheduled task history;
  6. validates all new mode values as `plan | goal | agent`; and
  7. validates `defaultCommandShell` as a known current-platform catalog ID,
     retaining a valid ID that is temporarily unavailable so normal runtime
     fallback can select the first available shell; and
  8. adds `plan_approvals.kind` (`NOT NULL DEFAULT 'plan'`, checked against
     `plan | goal`) when the column is absent, probing `pragma_table_info`
     first so a v8 database that already created the table from the current DDL
     is not altered twice; existing rows are Plan contracts by definition, which
     is exactly the column default; and
  9. sets `PRAGMA user_version = 11` only after every change succeeds; the
     subsequent v14 migration adds the plugin-session ownership sidecar.
  A malformed app-settings value, malformed scheduled-task `config_json`,
  invalid session or top-level scheduled mode, unknown or wrong-platform
  `defaultCommandShell`, parse, constraint, or write failure fails closed,
  rolls back the transaction, and leaves the pre-migration schema
  authoritative; the backup
  remains available for recovery.
  Legacy `planApprovalPermissionMode` is removed from the app settings JSON
  during migration; all unrelated settings remain intact.

- **Schema v15 is additive.** It adds the `turn_queue` table and its two
  indexes (D386 / ADR 0213) so the Host-owned turn queue survives a restart;
  no existing row changes, and a `pi.sqlite.v14.bak` copy precedes the step.
- **Schema v16 is additive.** It adds the session collaboration link and
  delivery tables, their lifecycle indexes, and the nullable
  `turn_queue.session_message_id` binding (D409 / ADR 0239). Existing
  conversations, turns, queue entries, and plugin data remain valid. A
  `pi.sqlite.v15.bak` copy precedes the migration; boot recovery retains
  durable queued deliveries but never replays interrupted work automatically.
- **Schema v17 is additive.** It adds the nullable `providers.owner_plugin_id`
  ownership column and its partial index (ADR 0259), so a provider row a plugin
  declares in `contributes.providers` is distinguishable from a user-created one
  — every pre-v17 row keeps a NULL owner. A `pi.sqlite.v16.bak` copy precedes the
  step. The v15→v16 session-collaboration step now stamps `16` (its own version)
  instead of the latest schema constant, so a v15 file can walk both steps in one
  launch.
- **Schema v20 is additive.** It adds nullable `turn_queue.user_message_id`
  and `turn_queue.voice_origin_json`; existing queue rows remain valid and
  unset. The migration keeps a v19 backup, and queue entries remain held until
  the existing Agent Host controller attaches.
- **Schema v22 is additive.** It replaces `idx_sessions_updated` with
  `idx_sessions_updated_id(updated_at DESC, id DESC)` for session-list ordering.
  It changes no rows or persisted fields; a v21 backup precedes the migration.
- **Schema v23 is additive.** It adds `sessions.title_source` and classifies
  existing placeholder titles as `default`; every other existing title is
  preserved and classified as `manual`. The migration keeps a v22 backup.
- **Schema v28 gates transcript schema v2** (ADR
  session-storage-delegated-histories). The v27→v28 step is stamp-only:
  no row changes, every row preserved, and a database-only
  `pi.sqlite.v27.bak` migration backup precedes it (fresh databases are
  stamped 28 directly). Because a pre-28 build skips unknown `child_ref`
  lines and would silently drop delegated rows on rewrite, the existing
  newer-version refusal at open fences older builds off the new format
  before any transcript is read. Upgrading is therefore one-way for older
  builds — recovery is a full pre-upgrade backup restore (database and
  transcripts together; the database-only migration backup does not cover
  transcript files), never a silent agent rollback; see
  [Session storage upgrade and recovery](/guide/session-storage-upgrade).
- **Opt-in delegation run records add no migration (ADR 0362).** The
  additive per-call records (schema 2, domain
  `pi-desktop.delegation-runs.v2`) accrue without rewriting existing rows
  or files and without a database schema change; the v28 gate above is
  unchanged. Seeding is source-driven: with a live source and no head,
  every existing call is recorded `PREEXISTING` (ineligible) — never an
  empty re-seed over a live source. A schema-1 record set is `Stale`
  (legacy fallback); a schema newer than 2 is a hard error. On opted-in
  reads, settled pre-existing v2/imported calls backfill under the
  session/snapshot/writer locks (bounded canonical walk, one published
  generation after a source recheck; `Stale` never publishes, invalid
  fails closed) — see the format paragraph above. All head/snapshot/tail paths are symlink-fenced, and
  session delete, owner rewrite/migration, and fork replacement remove
  the run files (and cache entry) with the owner, with the `ownerStamp`
  fence as second defence. No older-build/downgrade behaviour on a
  profile containing run files is claimed; backup/copy/relocation paths
  must carry or remove the run files with the owner file. Write cost is
  3 extra sync operations per child append plus periodic snapshot
  compaction every 512 tail revisions; no measured figure is claimed and
  acceptance is tracked separately.
- **Schema v14 is additive.** It adds nullable `sessions.deleted_at`, the
  partial deletion index, and `session_import_origins`. Existing sessions stay
  active and have no origin rows. The migration runs in the same guarded
  transaction and leaves the pre-v14 backup until the new schema passes its
  integrity checks.

The `largePasteThreshold` app setting is additive JSON rather than a database
schema field. Host settings reads normalize a missing, malformed, or
out-of-range value to 600, and settings writes validate the integer range of
1–1,000,000. Existing databases therefore gain the default lazily without a
destructive migration or a second settings store.
- Plan and Goal artifacts are never reconstructed from transcript content *(historical — D670 / ADR 0343)*. On
  startup,
  one transaction marks every `pending` approval and every `queued` or
  `running` execution state in `plan_approvals` as `interrupted`; associated
  running turns are marked `aborted` before RPC service begins. Pending
  sessions remain in their contract mode and already-approved queued/running
  sessions remain Agent. No approval response or execution from before the
  restart is accepted.
- The transcript file format carries its own `schema` field in the session
  header line; unknown line types are skipped, so additive file-format growth
  needs no reset.

## 8. Retention & maintenance

- audit_log: prune rows older than 90 days (configurable) at boot;
  `incremental_vacuum` afterwards.
- task_runs: keep last 100 per task (prune with the same boot pass).
- notifications: enforce the newest-200 global cap after every insert and at
  boot as a defensive repair; rows otherwise survive restart until cleared,
  pruned, or cascade-deleted with their session.
- transcript files: user data, never pruned or swept — removed only with
  their session (delete or scheduled-run cleanup). Orphan files (session row
  gone, file present) are preserved, not garbage-collected: the file is the
  source of truth and a future re-index can recover it.
- logs rotate at the file layer (D082); sessions are never auto-deleted.
- Attachment GC (later): sweep `attachments/` for hashes unreferenced by any
  transcript file.

## 9. Extensibility playbook

| need | mechanism | migration? |
|---|---|---|
| new message content kind (citations, diffs, voice) | new block `type` in the transcript file | no |
| new per-response metadata | `meta` key in the message line | no |
| new transcript line kind | new JSONL `type` (readers skip unknown) | no |
| new config domain (MCP servers, memories) | `kv` namespace | no |
| new provider/task knob | `config_json` key | no |
| new model capability | value in `capabilities_json` | no |
| new queryable/filterable field | promoted column | yes (additive) |
| new entity with relations (knowledge base, connectors) | new table | yes |

Rule of thumb: files/JSON for payloads the host merely stores and ships;
columns for anything the host filters, joins, sums, or indexes.

## 10. Secrets rules (unchanged)

1. The renderer never persists secrets
2. OS safeStorage remains the target primary backend; the shipped store is the
   encrypted-file backend (`file_fallback`) with its machine key beside the
   ciphertexts, and Settings must state that risk
3. Secret values never in SQLite; only `secrets_meta` bookkeeping
4. Exported sessions exclude secrets by default

## 11. Acceptance

1. Sessions and transcripts survive restart byte-identically (blocks, usage,
   tool results) — content reloads from `sessions/<id>.jsonl` with no
   UI-projection loss
2. Transcript load for a 5k-message session is one sequential file read; no
   message-content SQL on the hot path
3. Kill -9 during a running turn: boot marks the turn `aborted`, transcript
   intact up to the last fsync'd message line; a torn trailing line is
   skipped on read
4. Kill -9 between file append and index commit: the message still renders
   after restart; search misses it only until the next transcript rewrite or
   unindexed-replay repair reseats it (a `Task` settlement repaired that way
   indexes its effective overlaid row while its sidecar entry stays intact)
5. Opening a pre-v7 database archives it as `pi.sqlite.v6.bak` and starts a
   fresh v7 file; reopening the fresh file is a plain open
6. Scheduled tasks CRUD + run history round-trip through host RPC only
7. FTS finds CJK and ASCII substrings across sessions; deleting a session
   removes its index entries and both session files
8. Plugin uninstall clears `kv(plugin:<id>)` in one statement
9. Resetting sidebar preferences changes no `projects`, `sessions`, or
   transcript data; retained paths and organization choices survive a normal
   renderer restart when preferences are available
10. A tool call for session A resolves A's persisted project root even after
    the visible workspace switches to project B
11. A session's thinking level survives restart
12. Assistant thinking blocks round-trip independently from final answer text;
    the derived search text excludes thinking content
13. Regenerated assistant variants survive restart in
    `sessions/<id>.revisions.jsonl`; the live root user turn reloads with
    `revisionCount` / `activeRevision`, the pager can restore any archived
    branch, and switching branches never rewrites the revisions file. A branch
    that is still live is referenced, not copied, so repeated turns over one
    branch cost the file nothing; a branch that leaves the transcript is stored
    in full first, and a file written only by an older build still reads back
    message-for-message.
14. Completed and failed turns atomically create one durable notification;
    repeated terminal updates do not duplicate it, aborted turns create none,
    and the newest-200 cap survives restart
15. Notification list/unread, mark-read, mark-all-read, clear, and session
    cascade deletion use the documented indexes/transactions without changing
    turn or transcript data
16. Schema v7 first reaches v8 and then uses the guarded v8→v11 path. The
    v8→v11 migration is one atomic transaction with a WAL checkpoint and exact
    readable `pi.sqlite.v8.bak` before destructive work; schema v9 and v10
    receive `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak`. Persisted session,
    app-default, and scheduled `chat`
    values map to `plan`, sessions/transcripts and `plan_approvals` artifact/
    execution fields survive, `plan_approvals.kind` is added with existing rows
    defaulting to `plan`, and malformed app settings/scheduled config,
    invalid modes, or invalid default shells fail closed with the pre-migration
    schema intact
17. *(historical — D670 / ADR 0343)* SubmitPlan and SubmitGoal write exact Markdown bytes to a unique
    `.pi/plan/*.md` or `.pi/goal/*.md` file
    with SHA-256 and size; title/question stay structured and renderer reload
    retains only the pending row and original absolute deadline
18. *(historical — D670 / ADR 0343)* Full process restart marks pending/queued/running approval rows interrupted,
    aborts associated turns, performs no replay, keeps pending sessions in their
    contract mode,
    keeps already-approved interrupted sessions Agent, and rejects stale responses
19. *(historical — D670 / ADR 0343)* A scheduled or unattended Plan **or Goal** run fails before provider/artifact/
    queue work with `PLAN_REQUIRES_INTERACTIVE_SESSION`; no background path
    auto-approves either kind
20. Schema v14 plugin imports have host-generated session ids, one origin row per
    session, `(pluginId, source, externalId)` idempotency, no project or model
    binding unless an explicit host-created `projectId` is supplied,
    ownership-scoped reads/mutations, and recoverable trash before purge.
21. Schema v16 collaboration rows preserve source/target Session IDs and
    idempotency across retries, bind deliveries to their actual target turns,
    persist transcript provenance, create no duplicate completion callback,
    enforce permission ceilings and hop limits, retain queued work across a
    restart without replay, and cancel without deleting the target session.



## Active-turn steering transcript reservations

An accepted steering input is journaled through Electron's existing message
outbox with `meta.steering: true`, round-tripped as `UiMessage.steering`. Smart
Stop preserves that input even after renderer reload loses submission state.
If an assistant is still streaming, its provisional snapshot is queued
first to reserve its transcript position before the new user row. The host
stores the provisional row and an in-flight checkpoint, including an empty
reservation so crash recovery can settle it. Further stream checkpoints remain
valid while the indexed assistant has `status: streaming`.

`session.appendMessage` retains idempotent replay for completed messages. Its
narrow exception lets a terminal assistant replace an indexed streaming
assistant with the same session/message id. It updates exactly that transcript
line and search text, retaining sequence, owning turn and every other row.
Late partial snapshots and duplicate terminal snapshots cannot overwrite the
settled result. Recovery promotes the latest checkpoint in that same position.
The outbox likewise keeps a newer snapshot that replaces an append while its
host call is still pending. An optional `turnId` is retained only when the turn
exists and belongs to the target session; a missing or cross-session turn is
logged and omitted without rejecting or losing the message. If an older failed
append already wrote that message to JSONL, replay updates those lines and
rebuilds the deduplicated index in transcript order rather than appending again.
If `messages.id` already belongs to another session, the host remaps to
`{sessionId}:{id}` before any JSONL write; a replay of the original id is a
no-op against that remapped row. The outbox treats
`UNIQUE constraint failed: messages.id` as an ack and keeps draining (D444).
A permanently rejected append whose host error carries a `PERMISSION_DENIED:`
prefix is likewise dropped so the FIFO can continue; `PLUGIN_PERMISSION_DENIED`
and other host failures still pause while their retry budget lasts (D597). A
failure the outbox cannot classify is retried within the same host generation
on a bounded backoff (5s doubling to 60s) and quarantined after five
consecutive failures into `session-message-outbox.dead-letter.json` (newest 256
appends, oldest discarded first), carrying its payload, session id, timestamp,
and host error, so one unclassifiable head cannot starve every session's writes
(D656). A restarted host is a new generation and retries the head at once.
An `INVALID_PARAMS` refusal is a different class: the host parsed the request
and rejected the payload itself, so no retry can make that row writable. Such a
head is quarantined on its first refusal with the reason and payload intact,
and the next queued row (any session) drains in the same pass; it never spends
the transient budget while other sessions wait behind it. The retry schedule is
owned by the outbox: one timer, armed while a paused head still has budget and
also while a drain finds no live host (a bounded 5s recheck that spends no
attempt, quarantines nothing, and makes no RPC until `getHost` returns a live
host), cleared when the queue empties, when the head is quarantined, and on
shutdown (`dispose`), so an idle session's queued rows still drain without a
new enqueue. The owned timer never pins the process open (`unref`).
After `dispose`, an enqueue is refused and a session fence reports the wait as
paused rather than as a clean write.
Quarantined appends are never replayed automatically, and `session.delete`
drops that session's quarantined appends too.
When the 1024-entry cap remains
full after a flush attempt, enqueue logs the rejected key/session and rejects;
it does not report that entry as queued. Generic foreign-key errors are not
treated as acknowledgements. Steering into a claimed collaboration delivery
turn is extra human input: it must target that delivery's session, is exempt
from the delivery content/attachment contract, does not inherit the delivery
origin, and has any client-supplied `session_message` stripped. No schema
migration is required.

## 12. Native Pi session authority (ADR 0254)

Native Pi v3 sessions under the Pi agent session root are a second, explicitly
source-discriminated transcript authority owned by the Node agent sidecar. They
are never inserted into SQLite and never copied to the Desktop transcript
directory. `session.list` merges their projections with Rust-owned
Desktop summaries, and `session.get` routes by the opaque `native-pi:` id.
Discovery deduplicates native files that share the same JSONL `header.id`,
keeping the projection with the newest transcript `updatedAt`. The selected
file retains its path-derived opaque session id; duplicate files are not
rewritten or deleted, and their paths are omitted from the in-memory lookup
map for the current scan.

Detail reads take an immutable byte snapshot, parse it into an in-memory
`SessionManager`, and follow the current native branch. They must not call
persistent `SessionManager.open`, because that API may repair a missing newline
or rewrite an older format. Unknown/custom entries and unknown fields remain in
the source bytes; context-bearing custom messages and native compaction/tree
semantics are resolved by the pinned coding-agent SDK.

A native prompt opens the original file only after exact-v3, newline, cwd,
trust, saved-provider/auth, canonical-path, identity, and lease checks pass.
`AgentSession` and `SessionManager` append the native entries. Desktop host turn
and transcript append APIs are not invoked. Rename, delete, project move,
revision, Plan/Goal, collaboration, and queue operations remain unsupported
for native sessions in this slice. Forking is supported as described here and in
the runtime spec.

The 0.87.1 `context_edit` entry is part of the native v3 JSONL branch. It changes
only the SDK-built model projection by omitting or replacing a target message;
the original line and renderer history remain intact. It is not copied into the
Desktop transcript or SQLite, and needs no Desktop schema migration. The lease
guard covers `SessionManager.appendContextEdit` alongside the other native
append methods.

A native fork writes exactly one new v3 JSONL child in the parent's session
directory. Branch extraction runs against an in-memory manager over the parent
snapshot, then child title/parent saved model/thinking fallbacks are appended in
memory. Publication is a full write to an exclusive non-jsonl temporary file in
the same directory, followed by a same-directory hardlink to the final
`<timestamp>_<session-id>.jsonl` name. The staged file must still match the
captured device/inode/size/hash before the link, and the published child must
match that same identity and hash before the child detail is projected or
registered; a mismatch fails closed without returning a child. Cleanup removes
only files whose device/inode and content still match what this fork wrote
(complete files by size+hash, partial staging writes by byte prefix); foreign
files after a failed no-clobber link are never removed. The
parent file, its leaf, and any live runtime are never modified. The child header
carries `parentSession` with the canonical source path; that path stays inside
the sidecar.

The first slice has no projection cache or async scan bound; every list still
reads/parses complete files. Caching by canonical path/file identity/size/mtime
and bounded asynchronous scanning remain deferred performance work.

### Provider display order

`kv(ns="app", key="providers.order")` stores an ordered array of provider IDs.
Host-core owns updates through `providers.reorder`; missing metadata preserves
creation order, new IDs follow saved IDs, and deleted IDs are ignored. This
preference does not rewrite provider configuration or require a schema migration.

### Scheduled calendar provenance

The optional `config_json.calendarConfigured` boolean records explicit calendar
intent separately from the schedule object required by Hourly intervals.
Legacy Daily/Weekly rows with a saved schedule infer calendar intent; legacy
Hourly rows retain their fields but require explicit calendar confirmation
when converted. Known intent survives cadence changes and database reopen.
This additive JSON key needs no table or schema-version migration. Older
versions ignore the key and cannot enforce the new conversion guard.

## Physical operation usage ledger

Optional operation ID, origin, physical account/model and cost status augment
existing message/turn usage. `session.recordUsage` merges identities into the
existing turn `usage_json`; no schema migration or historical rewrite is needed.
Identified records are idempotent across event replay, outbox retries, tool results
and parent/subagent rollups. Legacy token-only rows remain readable and additive.
An unknown price is distinct from a known zero price; partial known costs remain
on the individual operations. Late usage targets its captured turn and does not
revive it or debit the currently active turn. Immediate nested parent and owning
Task remain separate optional transcript/event fields.
