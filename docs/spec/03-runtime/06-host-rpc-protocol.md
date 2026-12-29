# 06. Host RPC Protocol

## 1. Goal

Define the local protocol between:

- Electron main (orchestrator)
- Rust host-core (privileged backend)
- Node pi agent sidecar (tool requester / event source consumer via host)

MVP transport decision (**D001**):

> **stdio JSON-RPC over NDJSON**

## 2. Transport

- Process: Electron main spawns Rust host-core sidecar
- Channel: child process stdin/stdout
- Framing: one JSON object per LF-delimited line (NDJSON); CRLF is accepted.
  U+2028 and U+2029 inside JSON strings are payload, never frame delimiters.
  All Node stdio readers preserve UTF-8 characters across input chunks and
  release buffered fragments/listeners on transport close. A final unterminated
  frame is accepted at EOF for compatibility.
- Invalid JSON frames produce a diagnostic containing only the byte length,
  never payload text, before being discarded. Later complete frames remain
  readable. Existing session text is not rewritten or migrated.
- Encoding: UTF-8
- Request/response: JSON-RPC 2.0 style

The control pipe is resource-isolated inside host-core. One dedicated OS
thread reads stdin and one dedicated OS thread serializes stdout; request and
tool tasks never perform Tokio stdio operations. This keeps temporary OS
thread exhaustion from turning a pipe read/write into a Tokio blocking-pool
panic. The threads retry interrupted and transient nonblocking errors while
preserving one-message-per-line framing; an unrecoverable pipe error ends the
host and is handled by the normal Electron supervision path.

### 2.1 Runtime admission and backpressure

Host-core does not create an unbounded task or subprocess for every request.
The RPC dispatcher caps active requests at 32. `tools.execute` then enters a
bounded execution budget:

- 16 total tool executions
- 4 concurrent `Bash` processes globally, 2 per session
- 8 read/search tools globally
- 2 mutating tools globally, 1 per session
- 4 plugin tools globally
- 4 tool executions per session
- 64 queued tool executions globally

Permission prompts do not consume an execution slot. A full queue returns
`HOST_OVERLOADED` with retryable semantics in the tool result instead of
waiting indefinitely or spawning more work. The limits are host-owned so
Electron and the sidecar cannot independently over-admit the same resources.
Admission reserves total, tool-class, session, and session-mutation capacity
atomically. A queued call holds no execution capacity. When capacity returns,
the oldest runnable request is admitted; a request blocked by one class or
session does not block unrelated runnable work. Calls wait at most 30 seconds.
Dropping a waiting admission future or letting it time out removes its queue
entry and releases any reservation made before the caller receives its permit. The health counters report only
fully admitted reservations, including those awaiting delivery to the caller;
`queued` counts only requests still waiting for capacity.

Electron's `HostProcess` treats an explicit `HOST_OVERLOADED` response as
retryable backpressure for renderer-facing calls. It waits 50, 100, 200, and
400 ms between at most four retries, then returns the structured error to the
caller. This retry applies only to an admission rejection; transport failure,
timeout, and errors from an admitted request are never replayed.

### Request

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "method": "tools.execute",
  "params": {}
}
```

### Response

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "result": {}
}
```

### Error

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "error": {
    "code": 1003,
    "message": "PATH_OUTSIDE_WORKSPACE",
    "data": {
      "errorCode": "PATH_OUTSIDE_WORKSPACE",
      "details": {}
    }
  }
}
```

### Notification (server → client, no id)

```json
{
  "jsonrpc": "2.0",
  "method": "permissions.request",
  "params": {}
}
```

## 3. Handshake

On spawn, Electron must call:

### `app.handshake`

Params:

```ts
type HandshakeParams = {
  protocolVersion: 11
  client: "electron-main"
  clientVersion: string
  locale: string // default "en"
}
```

Result:

```ts
type HandshakeResult = {
  protocolVersion: 11
  host: "rust-host-core"
  hostVersion: string
  features: string[]
  capabilities: string[] // does not include "a2a"
}
```

Rules:

1. If protocol major version mismatches → abort boot
2. Electron should exit with actionable error if handshake fails
3. All subsequent calls require successful handshake
4. Version 4 introduced the durable notification inbox and the
   notification-bearing `session.endTurn` result.
5. Version 5 requires the host-owned `session.fork` snapshot operation; a
   version 4 host must be rejected before chat becomes interactive (ADR 0023).
6. Version 6 adds durable model-context checkpoints through
   `session.appendCompaction`; a version 5 host must be rejected before the
   runtime claims automatic context protection (ADR 0030).
7. Version 9 is the frozen ADR 0053/0054 contract: it covers the checkpoint
   Plan artifact/queue, active-turn Plan identity/CAS, explicit approval
   permission, shell catalog identity and dialect pin, streamed command output,
   and scheduled-task mode projection from `config_json`. A v7 or incompatible
   v8 host must be rejected before the UI becomes interactive.
8. Version 10 added the A2A protocol stack (ADR 0147): the host-core A2A broker,
   the `a2a.*` method domain, and the `a2a.task.event` / `a2a.push` host→client
   notifications. The `capabilities` array advertised `"a2a"`; a v9 host that
   could not advertise `a2a` was rejected before the UI became interactive.
9. Version 11 withdraws that stack (ADR 0165 / D326). The `a2a.*` methods and
   `a2a.task.event` / `a2a.push` notifications are gone. Handshake no longer
   advertises `"a2a"`. A v10 host or client is rejected before the UI becomes
   interactive, so a mixed pair cannot call a missing domain.

Protocol v11 is paired with host-core storage schema v23. Schema v12 had added
the A2A tables (`a2a_tasks`, `a2a_messages`, `a2a_artifacts`,
`a2a_push_configs`) via `migrate_v11_to_v12`; `migrate_v12_to_v13` drops those
tables, and v14 adds the plugin-session ownership sidecar and soft-delete
column. Schema v15 adds the Host-owned turn queue, and schema v16 adds the
session collaboration ledger and its turn-queue binding. Schema v23 adds
`sessions.title_source` to preserve default, manual, and plugin-generated title
ownership. A fresh database
creates neither A2A tables nor unowned plugin-session rows. The schema version is an
internal persistence invariant, not an additional JSON-RPC field; the
checkpoint architecture remains host-owned.

## 4. Method catalog (MVP)

### App
- `app.handshake`
- `app.health`
- `app.getVersion`
- `app.getOnboarding` — inline onboarding checklist state (D031)

`app.health` returns a diagnostic `toolBudget` object:

```ts
type ToolBudgetHealth = {
  active: number
  queued: number
  total: number
  shell: number
  reads: number
  mutations: number
  plugins: number
}
```

### Workspace
- `workspace.get`
- `workspace.set({ path })` — switch the active workspace and register the
  project. Registration never reorders: a path the host already stores keeps the
  ordering position (`projects.last_opened_at`) it was registered with, and only
  a path new to the host is registered with the current time. The active
  workspace and its project metadata still update as before.
- `workspace.clear`

### Review snapshots (ADR 0043)
- `review.rollback({sessionId, snapshotId})` — verify the current post-tool
  hash, restore the session-owned previous bytes, and return one of
  `rolledBack`, `alreadyRolledBack`, `conflict`, or `unavailable`.

### Projects
- `projects.list` — returns durable project records ordered pinned-first, then
  by last-opened time; includes records materialized by session imports
- `projects.create({ path })` — upserts a durable project record without
  changing the active workspace and returns the host-generated project id
- `projects.remove({ path })` — deletes one durable project row together with
  every session attached to it, removing those sessions' transcript, scratch,
  and review files and the project's durable memory, and never touching the
  project folder on disk. Idempotent: an unknown path returns
  `{ removed: false, sessionsRemoved: 0 }`. If the path belongs to a stored
  project group, deletion detaches that root in the same flow; deleting the
  primary promotes the first remaining root, and deleting the last root also
  removes the group record. The call is refused (1008 / `CONFLICT`) while any
  attached session has a running turn, before changing group membership, so a
  live turn never loses the transcript it is writing and a rejected delete
  leaves the project group unchanged.
- `project.memory.get({ path })` — returns the durable memory for the canonical
  project path, or an empty record when no memory has been saved
- `project.memory.set({ path, entries })` — normalizes and stores visual memory
  entries, derives readable `content`, and validates the 32 KiB limit. The
  derived value is injected into that project's next runtime context as
  user-provided context. `{ path, content }` remains supported for legacy
  callers and returns a memory record without structured entries.
- `project.groups.list` — returns one host-owned logical group per named
  project. Existing path-only records are compatibility `legacy` groups.
- `project.group.create({ name, folders })` — validates the display name and
  local directories, stores the ordered roots, and returns the new group
  without changing the active workspace. A non-legacy root cannot belong to a
  second group.
- `project.group.rename({ groupId, name })` — persists the group display name.
- `project.group.update({ groupId, name, folders, primary? })` — edits the group
  name and ordered roots. The stored primary root must remain first; naming a
  `primary` promotes that selected root and reorders the roots around it, while
  omitting it keeps the stored primary and refuses dropping it. Duplicate roots
  are removed, a `primary` outside `folders` is rejected, roots owned by
  another non-legacy group are rejected, and a root with existing chats cannot
  be detached. Removed roots are retained as suppressed historical paths rather
  than reappearing as standalone legacy groups.
- `project.group.memory.get/set({ groupId, entries })` — reads or normalizes
  shared group memory using the existing 32 KiB entry limit.
- `project.group.instructions.get/set({ groupId, content })` — reads or stores
  shared group instructions using a bounded host-owned value.
- `project.group.context({ path })` — resolves the group containing a primary or
  member root and returns its shared instructions and memory for runtime launch.
  Legacy groups return no group context so the path-scoped compatibility APIs
  remain authoritative. Builtin tools default to the primary root; absolute
  paths under registered additional roots use the same canonical containment
  resolver and never become arbitrary external access.

### Secrets
- `secrets.set`
- `secrets.delete`
- `secrets.has`
- `secrets.getForRuntime` — main/host only, never reachable from the renderer
- // never `secrets.get` to renderer logs

A provider row has two independent refs — `secret:provider:<id>:api_key` and
`secret:provider:<id>:oauth` (D237/D240). The generic methods above serve both, so a
vendor-account credential needed no new host method. `ProviderPublic` therefore
reports `hasSecret` (true for **either** credential), `hasOauth`, and the
non-secret `oauthAccountLabel`; `providers.create` / `providers.update` accept
`oauthAccountLabel` and optional `headers` (stored in `config_json.headers`,
cleared with `{}`), and `providers.delete` clears both refs for
exactly one row. Login orchestration and token refresh stay in Electron main
and never reach this protocol — see [14-secrets-storage](14-secrets-storage.md)
§10. An OAuth row's headers are edited after the account exists and apply
to later refresh and inference; the vendor picker does not collect them.

### Settings
- `settings.get`
- `settings.set` — optional `networkProxy` (`system` / `direct` / `custom`).
  Custom requires an `http`/`https`/`socks5` URL. host-core uses the stored
  value for marketplace `curl --proxy` and does not put it on process env.

### Sessions
- `session.list` — returns summaries with host-authoritative `messageCount`
  alongside the existing session metadata
- `session.create` — accepts optional `thinkingLevel` and optional
  `inheritPermissionFromSessionId`; when present, the host copies the existing
  session's persisted permission mode atomically, while omission preserves the
  existing `inherit` default. Missing/null thinking level defaults to `off`.
  Optional `isolated: true` (ADR 0329) also requires `projectPath` and gives
  the new session its own git worktree before it returns; if the worktree
  cannot be created the session is deleted again and the call fails with a
  `WORKTREE_*` error (§7).
- `session.fork` — accepts `sessionId`, an optional caller-provided display
  `title`, and optional `throughMessageId`; creates
  one independent session from the source's current active canonical
  transcript, truncated inclusively at the selected message when supplied.
  The child inherits project/provider/model/mode/thinking and
  permission configuration, receives new message/tool-call ids, and starts
  without turns, revisions, notifications, artifacts, grants, or scratch data.
  Missing sources or anchors return `NOT_FOUND`. While a Desktop source runs,
  only a completed assistant prefix containing no indexed messages owned by a
  running turn is allowed. This check and publication share the host RPC lock.
  Whole-session, non-assistant, streaming/error, or live-turn anchors return
  `CONFLICT`, normalized by Electron to `AGENT_BUSY`. The source turn continues
  without sharing runtime state with the child.
  Accepts an optional response bound: `messageLimit` is the positive number of
  newest child messages to return, `contentLimit` the positive per-field
  character budget of that page (clamped like the `session.get` cap). Both are
  presentation-only — the child transcript, checkpoint chain, pasted inputs, and
  turn/message ids are published in full either way. An absent bound keeps the
  legacy whole-transcript answer, so existing callers see the same payload. A
  bounded answer carries `messageStart`, `messageEnd`, `hasMoreBefore`, and
  `hasMoreAfter` with `session.get` page semantics; older child pages are read
  back through `session.get`. A non-positive bound returns `INVALID_PARAMS`
  before anything is committed.
- `session.get` — accepts an optional renderer read window:
  `messageBefore` is the exclusive zero-based end offset, `messageLimit` is
  the positive page size, and `contentLimit` is the positive character budget
  for the derived display projection. The response includes
  `messageStart` and `hasMoreBefore` when a window is requested. Omitting all
  three options returns the complete lossless UI projection for sidecar and
  mutation callers. Window offsets are physical transcript message-line
  positions, clamped against the cached transcript layout rather than the
  deduplicated session index counter, and a window is served by seeking to its
  first selected line instead of scanning the history before it.
  Optional `messageAround` centers that window on a stable message ID resolved
  against the canonical file, requires `messageLimit`, and excludes
  `messageBefore`. Missing IDs return no session. The focused user/assistant
  message retains its complete text; neighboring text and tool fields stay
  capped. Bounded reads also return exclusive physical `messageEnd` and
  `hasMoreAfter` to support contiguous forward pages (ADR session-content-search).
  When the selected message has `parentToolCallId`, optional `navigationParent`
  contains the latest matching Task tool-call projection from the same canonical
  transcript. It is capped separately and does not widen the window or alter its
  cursors. Ordinary and uncapped reads omit this navigation-only field.

  A renderer read may also name the surface it belongs to (ADR 0335):
  `historyScope` is `{ kind: "main" }` or `{ kind: "delegation", id }`, with
  `main` carrying no `id` and the delegation id a non-empty trimmed string;
  any other shape is refused with `INVALID_PARAMS` (1002). Omitting
  it keeps the contract above exactly: physical offsets, every message in the
  page, and the full projection for sidecar and mutation callers. A `main`
  page selects physical rows with no `parentToolCallId`, and its budget counts
  those selected top-level records only — internal system and empty rows still
  count, because which records a surface draws is the renderer's decision. A
  `delegation` page accepts a chain's stable `delegationId` or its legacy
  `Task` tool-call id and selects that chain's direct child rows across all of
  its resume runs; a delegation the delegate itself started is a different
  chain. An id that resolves to no chain returns `{ session: null }`, like a
  missing `messageAround` target; a chain that resolves but has emitted no
  child row yet answers with an empty page. The response echoes a canonical
  `historyScope` — the earliest root dispatch's `delegationId`, falling back to
  that root's `Task` tool-call id — not the id the caller sent, and may carry
  `historyContext`: every `Task` and `Task(resume)` message of the chain
  returned outside the page budget as display context, in the same class as
  `navigationParent`. A `main` page centred on a nested target centres on the
  owning top-level root's neighborhood and reports `navigationParent` (the
  direct parent `Task` call), so a child search hit opens where the owning
  dispatch lives and the renderer switches to that chain's `delegation` scope
  for the child itself. `hasMoreBefore` / `hasMoreAfter` are computed over the
  selected rows of that scope, `messageBefore` is a physical exclusive cursor
  over that selection, and `messageStart` / `messageEnd` stay physical
  positions. Additive; no protocol version bump.

  A `delegation` answer may also carry `historyRuns`: one entry per chain
  `Task` / `Task(resume)` call of the echoed `historyContext`, stating that
  run's physical opening as `{ callId, taskMessageId, taskIndex,
  firstChildIndex? }` (ADR 0341). `taskIndex` is the call's own `Task` row
  position; `firstChildIndex` is the smallest selected child position of that
  call and is omitted when the call has no selected child, so no position is
  fabricated. The field describes chain-global physical facts, not page
  bounds — the renderer uses the retained window only to page and sort rows;
  prompt visibility follows visible child rows, not this field — and it is
  omitted for `main`, unscoped, legacy,
  and empty answers. A renderer reading an older host that omits it must not
  guess a run head from `messageStart` / `hasMoreBefore`.
  `session.get` also accepts `announceOrder: true` (ADR 0348). On a bounded
  read whose transcript has at least one stored coordinate, the Host sorts the
  selected scope by zero-based canonical ranks derived from the one-based
  effective canonical coordinate (the host's per-run remap of the stored
  `announceOrder` on a mixed line, or the barrier coordinate for a legacy
  row) and physical position, so
  a legacy prefix orders before an overlapping stamped suffix. It pages and echoes
  `messageStart` / exclusive `messageEnd` in that rank space, maps ranks back to
  physical rows for the file read, and answers with `order: "announce"`;
  `historyRuns` adds `taskRank` and `firstChildRank`. Rows carry the one-based
  write-once `announceOrder` stamp, an optional `contextAnchor` (ADR 0352:
  the stamp of the input the row's generation consumed, frozen by the
  runtime at request preparation), the host-served structured
  `canonicalPosition` `(contextAnchor ?? announceOrder,
  contextAnchor ? announceOrder : 0)` on every row of a canonical answer,
  and the legacy scalar `canonicalCoord`. The renderer orders canonical
  rows by `canonicalPosition`; a row with only `canonicalCoord` maps to
  `(canonicalCoord, 0)`, and the scalar never overrides a served tuple.
  There is no per-party ordering branch: main and child rows compare on
  the same tuple in live, host-read, and reloaded windows alike. The host's rank cursors and
  `historyRuns.taskRank` / `firstChildRank` stay paging and ordering metadata:
  they are not row sort keys, and they do not decide which Task prompts are
  drawn. A row without a stamp keeps
  the host array order, the explicit legacy/native path; no position is
  interpolated from a page cursor or a page-local index. A run with no
  selected child has no `firstChildRank` but still has `taskRank`.
  An omitted option, an unbounded read, or a transcript without stored
  coordinates keeps the exact physical contract above with no `order` echo.
  The renderer sends this option only for bounded delegation reads; the Host
  never invents a coordinate for a legacy row.

  The shared boundary normalizes the field before it crosses IPC: an
  untrusted or malformed scope resolves to the unscoped read, never to a
  silently filtered one. An unscoped reference client that keeps its legacy
  behavior must not receive the field at all, so absence — not an empty echo
  — is what marks a legacy answer.

  `session.get` also accepts `projectChildPayloads: true` (ADR 0335 §11), the
  local display opt-in that lets a bounded latest `main` answer replace each
  selected child row's bulk payload with a wire-only
  `childPayloadSummary: { hasContent, hasThinking }` marker. The Host projects
  only when all of these hold: `historyScope` is `{ kind: "main" }`,
  `messageLimit` is positive, and the request carries no `messageBefore`, no
  `messageAround`, and no `announceOrder`. Every other read — a `before`
  page, an `around` read, an announce-ordered read, a `delegation` read, and
  every unscoped/full read — never projects; on an ineligible read the flag
  is ignored and the legacy projection is returned. Only the literal `true`
  opts in: absence or any other value keeps the exact legacy answer, which
  is also what an older renderer that never sends the field receives from
  this Host, and what this Host answers to a newer renderer when the field
  is absent. A projected child keeps its position, count, and semantic facts
  (id, role, `parentToolCallId`, agent/tool identity and status); the
  booleans state whether the persisted row carries content/thinking.
  Top-level rows, nested `Task`-family rows, and row forms the Host does not
  project are returned unprojected and unmarked. Projection shapes only
  this answer: persisted rows, physical coordinates and cursors, and model
  context are unchanged, and no protocol version bump is involved.
  `session.get` also accepts `projectChildFacts: true`, the stronger
  display opt-in under the same bounded latest `main` eligibility (literal
  `true`, `historyScope` `{ kind: "main" }`, positive `messageLimit`, and no
  `messageBefore`, `messageAround`, or `announceOrder`; every other shape is
  ineffective and keeps the legacy answer exactly). When honoured, the Host
  omits each eligible cold child row whose parent resolves unambiguously to a
  retained structural delegation-start `Task` row (bare-name rule at any
  depth; no structured delegation id required, so a handle-less legacy call
  resolves by call id alone), folding the canonical per-call facts onto that
  `Task` row as `childRunFacts: { firstAgentName?, hasRunFacts, hasAnswer,
  latestUsage? }` — first attributed agent name, run-facts presence, run
  answer presence, and the latest valid child assistant usage (occupancy
  > 0) with every operation identity preserved. The answer is marked
  `mainDisplayProjection: "childRunFacts"` only when at least one row was
  actually omitted. When both opt-ins are sent on an eligible read, the facts
  mode is exclusive: payload redaction never runs, and the combined answer
  equals facts-alone. Structural `Task` rows stay at every depth with their
  actually omitted; structural `Task` rows stay at every depth with their
  identities, parents and payloads untouched, so the retained count is the
  counted top-level rows plus any structural `Task` rows inside the span —
  never a claim of at most the page limit when nested delegations are
  unbounded. Rows that do not resolve unambiguously (unknown or duplicated
  parent call, `nestedParentToolCallId` lineage, already-reduced rows, and
  unsupported shapes such as attachments or still-streaming rows) stay full
  and unmarked; facts are derived only from rows already inside the page's
  span, never aggregated from off-page children. Physical coordinates,
  cursors and compaction records are identical to the non-opted-in page.
  `childRunFacts` is a display-only fence: the RPC writers reject any row
  carrying it (including a forged marker on an ordinary row), and
  `ui_to_record` never persists it. On the same bounded latest `main`
  shape (and the legacy bounded-latest window), a retained eligible
  `Task` row may also carry an optional earliest-chain-title fact
  (`chainDescription`): the earliest non-empty normalized `description`
  over that call's directed resume-reachable chain, derived host-side
  from layout metadata plus targeted reads of only the candidate `Task`
  rows — off-page roots included, never a whole-history fetch and never
  unrelated child bodies. It is independent of `projectChildFacts` (no
  new RPC flag), derived inside the page read's own layout closure on
  that closure's borrowed layout and the page's surviving
  snapshot-overlaid records — never a fresh layout recovery — reusing
  retained page rows so only extra candidates cost IO. Extra candidates
  are capped before any frame is read at 64 rows and 256 KiB (owner
  frame spans first, then snapshot spans checked from resident cache
  metadata before any clone, via the resident-only bounded snapshot
  overlay); over-budget, evicted/stale-resident, or otherwise
  undecidable evidence omits the page's facts instead of unbounded IO
  (a missing sidecar still derives). It is a read-only display
  projection: `ui_to_record` never persists it and the RPC write guard
  (`reject_child_payload_marked`) rejects any incoming row carrying it,
  forged included — while the renderer API strips only
  `chainDescription` on its durable rewrite paths (replace messages,
  save/activate revision), never mutating its input and leaving
  `childRunFacts`/`childPayloadSummary` rows to fail at the host. Absent
  on every other read shape (canonical, around, before-cursored,
  announce-order, unbounded) and whenever no unambiguous title is
  derivable (ambiguous, duplicated, or undecidable chains stay
  unstamped). Absence is backward-compatible: the renderer's
  page-local/full-read derivation stands as fallback, and a derivation
  failure serves the page unstamped rather than failing a read that
  otherwise served. Internally the Host plans
  packed-child omissions before pack deserialization on this eligible
  path (one shared `child_facts` policy for the legacy
  materialize-first fold and the pre-pack path, folded together in page
  order; see [04-data-storage](04-data-storage.md) §2.1, "Pre-pack
  planning for the bounded latest-`main` facts read"). New `child_ref`
  lines carry a compact optional hint (additive, same ref version;
  older records without it materialize normally), derived at pack time
  for provably single-block-category shapes only. This changes no wire
  field, cursor, count, or eligibility rule above: the answer is
  byte-identical to the legacy fold and `mainDisplayProjection:
  "childRunFacts"` still appears only when a row was actually omitted.
  Every row the plan cannot prove (no hint, ineligible or unsupported
  shape, multi-block row, non-`tool` row carrying a `tool_call` block,
  oversized agent/usage values, nested/duplicated/aliased parent,
  duplicated id) is served full and folded by the legacy path. Every
  omitted frame is verified on that same read (SHA-256 + id + hint bind
  against its ref, fail-closed — corruption after a prior read, a
  tampered ref or hint, a transplanted hint, or an owner-id mismatch
  errors instead of folding), so the hint never
  behind the read. `runtimeProjection` below is unaffected and still
  resolves every frame it retains. An older Host ignores the unknown
  field and answers the legacy full span, which the renderer detects by
  the absent discriminant.
  `session.get` also accepts `runtimeProjection: true` (ADR
  session-storage-delegated-histories), the sidecar cold-start opt-in, and
  `compactionProvenance: true` (ADR 0365), the sidecar's cold-start
  provenance opt-in. The provenance flag opts in only as the literal
  boolean `true` on the runtime-projection shape (the unbounded, unscoped
  read honouring `runtimeProjection`); any other value or shape is simply
  not opted in — never an error — and answers with the exact legacy shape.
  When opted in, the Host echoes the literal `compactionProvenance: true`
  in the session detail only when that same read actually served a
  non-empty validated chain: never beside an empty chain, never beside a
  legacy or quarantined (source-less) chain, and never on a
  non-runtime-projection read. The echo alone never authenticates the
  chain shape — the runtime re-checks every record's mandatory `source`,
  its boundary agreement, established digest tag, and base chain naming
  the previous record (null for the first), with the active checkpoint
  equal to the chain tail; a non-empty chain without the echo, or with an
  invalid shape, refuses the boot (fail closed, never truncated to a
  valid prefix), while an empty chain needs no echo because the complete
  raw history serves instead. It is
  honoured only on the ordinary unbounded, unscoped read — literal boolean
  `true`, no `historyScope`, no `messageLimit`/`messageBefore`/
  `messageAround`, no effective `contentLimit`, no `announceOrder: true`.
  Every other shape (scoped, bounded, any non-boolean value, absent)
  ignores the flag and returns the exact legacy answer; an older Host
  ignores the unknown field the same way, so no protocol version bump.
  When honoured, the answer keeps the `SessionDetail` shape, physical
  order, counts, and validated compaction chain of the uncapped read, and
  never omits a row: parent rows and child non-tool rows (including the
  final assistant report) stay full; child `Task`/`TaskWait`/
  delegation-start, referenced-parent, and duplicated-call rows stay full;
  `Read`/`Glob`/`Grep`/`BrowserPreview` child rows keep their exact
  `toolArgs` and carry `readResultLineCount` on the existing
  `childPayloadSummary: { hasContent, hasThinking }` marker (the result
  text's line count under the runtime's split semantics, so read-file
  statistics survive without the body); every other child tool row is a
  marked shell keeping its identity/threading facts with the body removed.
  Marking is by `childPayloadSummary`, never guessed from an empty body,
  and writers reject such rows, so a projected answer can never be
  persisted back. The count is computed once at write time into the stored
  reference and injected onto the wire summary object by the RPC layer
  (the `ChildPayloadSummary` struct itself carries only `hasContent`/
  `hasThinking`); the bounded `main` display path keeps its pre-existing
  summary shape and gains no count field. An eligible read serves schema-v2
  files from their references (migrating a v1 file on first use,
  04-data-storage §2.1/§7). Lazy completion of a chain the
  runtime actually resumes uses the existing unbounded `delegation`
  `historyScope` read (§ above), never this flag.
  `session.get` also accepts `delegationRuns: true` (ADR 0362), the
  opt-in run-record authority. It is honoured on exactly two shapes:
  (a) the bounded latest `main` display read — literal `true`,
  `historyScope` `{ kind: "main" }`, positive `messageLimit`, no
  `messageBefore`/`messageAround`/`announceOrder` — sent only behind
  the renderer idle gate (the renderer sends it only while the session
  is idle); and (b) the ordinary unbounded cold-start read — literal
  `true` with `runtimeProjection: true` and no `historyScope`, no
  `messageLimit`/`messageBefore`/`messageAround`, no effective
  `contentLimit`. Every other shape ignores the flag and returns the
  exact legacy answer; either existing flag alone
  (`projectChildFacts`, `runtimeProjection`) keeps its behaviour above
  exactly, including its integrity rules. The answer echoes
  `delegationRuns: true` iff a run-record path actually served the
  read; an absent echo means a legacy result, whatever was requested,
  and an older Host's absent echo is detected the same way. No protocol
  version bump. On shape (a) the display is the exact existing
  `childRunFacts` semantics above, sourced from the per-call records
  with page-local caps (facts for the calls on the returned page only,
  never aggregated off-page), the same display-only fence, and
  identical physical coordinates, cursors, and compaction records. On
  shape (b) the answer preserves parent chronology and the original
  structural `Task`/`TaskWait`-family rows, and each child's final
  assistant recovery row including its original content/thinking/
  usage, while ordinary child chatter is omitted entirely — not shipped
  as shells, so counts on this shape reflect the omission. The cold
  answer on this shape (only when the run-record path served it) also
  echoes `delegationRunHistory?: Array<{ callId: string; childCount:
  number; readFiles: string[]; readLineCount: number; lastRowAt?:
  number }>`, one entry per independently shortened `Task` call:
  `childCount` is the distinct directly-owned child count including the
  retained final row; the agent name is the seed's when it matches, else
  the record fallback; `readFiles`/`readLineCount` follow the runtime
  `extractReadFiles` semantics exactly (read tools
  `Read`/`Glob`/`Grep`/`BrowserPreview` only, targets deduplicated
  preserving order, line count by that rule, `details.agent`
  authoritative); `lastRowAt` is the numeric maximum epoch-ms across
  all children (not last-appended; TS `createdAt` units), omitted when
  none is valid. Display reads are unchanged by this field. For a
  supported history neither shape does pack I/O or per-child planning;
  missing or unsupported old data takes the exact legacy path.
  Present-but-invalid records fail the read closed (no empty fallback);
  body-only pack corruption is deferred to the canonical/detail/child
  access that opens the body, while full, detail, and resume reads keep
  full integrity. Resume completion stays lazy: the runtime performs
  the existing scoped `delegation` fetch based on the
  `delegationRuns: true` echo in the cold answer (no echo, legacy resume
  path), and a failed fetch, `session: null`, or scope-echo mismatch
  remains a hard error for that resume. Records are additive and
  append-safe across restart: child appends and same-id settlement-snapshot
  refreshes write nothing to the run files — the fence moves and the next
  opted-in read rebuilds once from the live source, so superseded facts or
  final rows are never served (04-data-storage §2.1). The on-disk format is
  schema 4 (domain `pi-desktop.delegation-runs.v4`; session+generation-scoped
  head/snapshot published last as one generation, the head self-paying and
  carrying `sessionId` and the generation, per-record Task binds, and the
  `ownerStamp = identity|len|mtime_ns|ctime_ns` source fence — at equal
  length an exact stamp is required, otherwise `Stale`; retained final
  assistant rows are capped at 256 KiB with larger runs falling back to
  legacy, snapshots are writer-bounded to the 64 MiB loader maximum (over-budget
  runs demote to a slim ineligible record or are omitted — never an unreadable
  published snapshot), and `readFiles` is bounded by total distinct-target bytes
  (64 MiB global max, no file-count cap) — format and limits in 04-data-storage §2.1). A crash before the
  head rename keeps the previous head+generation authoritative. A
  schema-2 interim (journal-format), schema-3, or schema-1 record set is `Stale`
  (never served, replaced wholesale by the next build); a schema newer
  than 4 is a hard error. On an opted-in read, settled pre-existing
  v2/imported calls fold into the one built snapshot under the session
  write lock, the snapshot guard, and the per-session build lock (one
  locked generation publish after a live-source recheck; invalid fails
  closed; still-active, duplicate, dispatch-refused (no delegation id),
  or ambiguous calls keep the legacy answer — see 04 §2.1). A stale source
  fence never serves the stale snapshot: the opted-in read rebuilds from
  the live source, or serves legacy if the walk aborts; a prior run whose
  one ordered `coveredDigest` still matches the digest recomputed from the
  fresh layout is reused without re-reading its
  pack, so an unrelated append does not force a full re-read of stable calls. While any
  checksum, bind, coverage, or symlink failure under a present v4 head
  fails closed, session delete, owner rewrite/migration, and fork
  replacement remove the run files with the owner under the build lock
  (the `ownerStamp` fence is the second defence). Write cost is zero
  extra syncs per child append; one snapshot publish per opted-in build;
  no measured cold-boot/append figure is claimed, acceptance is tracked
  separately, and no older-build/downgrade behaviour on a profile
  containing run files is promised. Admission for the delegated finish
  is bounded in two awaitable stages inside the ordinary 135 s request
  budget, both taken before any capture: a per-session stage admits at
  most one heavy finish per session, and only then does the request
  consume one of at most four shared global heavy-finish permits
  across sessions, carried into the blocking finish. Same-session
  followers therefore queue holding no global permit, blocking thread,
  state lock, or transcript copy, so one busy session cannot exhaust
  the global bound and delay unrelated sessions; the summary/source
  capture is taken fresh after both admissions, and a timed-out or
  dropped waiter leaves its queue without wedging the session. On the display shape, composition is
  per call: calls the records serve take their facts from the records and
  every other call on the page folds exactly as the non-opted-in read
  does, so a mixed settled+running page equals the legacy page (ids and
  facts) with the echo on when at least one call was served. On the cold
  shape, `delegationRunHistory` carries one entry only per call that was
  actually shortened and whose served Task row carries a replayable chain
  identity (a non-empty delegation id and a persisted agent identity,
  chained through any resume edge the runtime rebuild would follow); a
  dispatch-refused Task with no delegation id never emits a summary.
- `session.announceSeed({ id })` — additive read of the next first-announcement
  coordinate for a session. It returns `{ seed }`, one greater than the largest
  effective canonical coordinate (the host's per-run remap on a mixed
  legacy/stamped line), so a restarted allocator never reuses a
  coordinate and never re-enters the legacy range. The seed is in effective
  currency: writers mint and store it directly, the host re-derives the same
  effective coordinates on every read, and a seed → append → reopen round
  returns the same coordinate with the next seed one past it. A missing
  session fails the read.
  Electron main calls it only when creating or opening a local session and
  tolerates an older host without the method. No protocol version bump.
- `session.getSummary` — internal metadata-only read for Electron Main
  callers that need the session header without the transcript body:
  `{ id }` answers `{ session: SessionSummary | null }` with the identical
  missing/invalid-id semantics as `session.get` (missing id →
  `INVALID_PARAMS`; unknown id → `{ session: null }`). The summary is the
  same database row `session.get` embeds in its `SessionDetail`, including
  the worktree badge and the project-path-derived `remoteWorkspace`
  decoration; `messageCount` remains the `last_seq` allocator value, not a
  logical message length. It never reads the transcript file, layout,
  snapshots, or compaction source, so it stays available when the
  transcript body is missing or being rewritten. Additive; no protocol
  version bump.
- `session.getContextState` — internal header plus active-checkpoint read
  for manual context rebuild/undo preflight and transport-deadline
  reconciliation, which must not transfer the transcript to Electron Main
  or the runtime service: `{ id }` answers `{ session: SessionSummary |
  null, checkpoint: { id, strategy?, rebuildMode? } | null }` with the
  identical missing/invalid-id semantics as `session.get` (missing id →
  `INVALID_PARAMS`; unknown id → `{ session: null, checkpoint: null }`).
  The header is the decorated `SessionSummary` `session.getSummary`
  serves (worktree badge and `remoteWorkspace` included). `checkpoint` is
  the last checkpoint of the same projection `session.get` serves as its
  `compaction` — legacy records kept, source-bearing records only while
  their captured prefix and base still validate, so an invalid newest
  record exposes the valid one it superseded — reduced to its `id` and the
  `strategy`/`rebuildMode` recorded in its `details` (copied verbatim when
  strings, omitted otherwise; callers keep the existing normalization).
  No messages, checkpoint chain, summary text, retained tail, or source
  crosses. Except when the validated layout proves the durable line holds
  no checkpoint at all — no compaction offsets and a file length exactly
  the layout's scanned length, so no torn or appended tail can hide one —
  and the answer is `checkpoint: null` without scanning the history, the
  host still scans and validates the history behind the projection; only
  the transfer and UI materialization are avoided. Any doubt (layout or
  metadata failure included) takes the full scan.
  `session.getSummary` itself never reads the transcript and gains no
  compaction field. Additive; no protocol version bump.
- `session.getStatistics({ id, messageBefore, boundaryMessageId? })` — narrow
  prefix read for the context usage inspector's earlier own rows, served
  without transferring message bodies. `id` and `messageBefore` are both
  mandatory: `id` a string and `messageBefore` a non-negative integer
  physical message-line exclusive boundary, selecting the prefix
  `[0, messageBefore)` clamped to the layout's message count; any other
  shape is `INVALID_PARAMS` (1002). An optional third field,
  `boundaryMessageId`, anchors the boundary: a string (the empty string is
  a legal value), or `null`/absent, which the host treats as absent; any
  other type is `INVALID_PARAMS`. The durable boundary token is read by
  the API from the first row of the durable `session.get` response, before
  live rows are merged, and is carried along the window — never derived
  from `state.messages[0]`. When the token is supplied, the Host verifies
  that the physical row at index `messageBefore` exists and its id matches
  the anchor; on mismatch or absence it fails with the exact stale code
  `1008` / `STALE_BOUNDARY`, which surfaces as a visible error state at
  the renderer with no fallback to the legacy pager. Without an anchor the
  boundary simply clamps. This prevents a prefix rewritten or deleted
  during the read from being mixed with a stale live window. The token is
  supported for local sessions' latest physical window only; announce-order
  rank scopes do not use it.
  It returns either the success shape, unchanged,
  `{ rows: StatsRow[] | null, startsWithBoundary: boolean }`, or exactly
  `{ unsupportedReason: "ambiguousMessageIdentity" | "legacyPackedIdentity"
  | "unstableSource" }` and nothing else — a defined
  unsupported-read-representation answer, not a generic error.
  An unknown session answers `rows: null` with `startsWithBoundary: false`;
  on the supported path that is an error state at the renderer (live window
  only), never a fallback signal.
  `createdAt`; the optional fields are `status`, `responseDurationMs`,
  `modelStreamDurationMs`, `throughput`, and `usage`, plus — for `tool`
  rows, from the first `tool_call` block — `toolStatus`, `toolCompletedAt`,
  and `toolDurationMs`. Conversion mirrors `record_to_ui` field-for-field
  over this subset (meta status/usage/durations/`throughput`, first-block
  tool fields); `providerWaitMs` is never synthesised, and no body/`blocks`,
  checkpoint, snapshot, or child-payload content crosses the boundary.
  Within the prefix the canonical dedupe applies: one stats row per own
  message id, keep-last content at the first slot. A main id duplicated
  across 1000 raw physical lines is therefore counted exactly once — the
  legacy pager may double-count such a row, and the new correct value
  deliberately does not preserve that legacy bug. No claim of full-field
  bit parity with the legacy pager is made. Ownership mirrors the JS
  truth: a row is nested when `parentToolCallId` or
  `nestedParentToolCallId` is a non-empty string; an empty string or a
  non-string value mirrors an absent field and stays own. Supported cost
  boundary: packed child rows are classified from the layout's `child_ref`
  identity alone — the owner line is not read, the pack frame is never
  opened, and no pack body is read (zero pack-body bytes). Legacy inline
  child rows are not in the layout, so the current correctness path reads
  those inline lines inside the prefix only to extract identity/metadata
  for the cross-ownership check; it never materialises or returns their
  bodies, and no zero-child-body claim is made for inline children.
  Identity that cannot be proven safely is a defined unsupported
  representation, not a generic error: a message id appearing as both an
  own row and a child row inside the prefix answers
  `unsupportedReason: "ambiguousMessageIdentity"`; a legacy packed ref
  whose identity cannot be proven answers
  `unsupportedReason: "legacyPackedIdentity"`. A missing own id or bad
  JSON on a candidate line remains a real error (`INTERNAL`). Snapshots
  and checkpoints are not read: a Task snapshot overlay copies only the
  launch row's first `tool_call` result/text, so every projected field is
  identical with or without the overlay. `startsWithBoundary` reports
  whether the canonical sequence's first physical row is an own
  `user`/`system` row (the survivor after dedupe), and the renderer
  applies it as the seam of the folded prefix. Capture is brief, the
  own-row projection runs off the global lock, and the result is
  revalidated against an owner-file fingerprint plus the session summary
  before serving — snapshot or child-pack version changes alone do not
  invalidate the statistics answer. Owner changes allow at most two
  projection attempts (initial plus one retry); after the second attempt
  the gate is released and the answer is
  `unsupportedReason: "unstableSource"`. The outer 135 s budget bounds the
  request; it does not permit recomputation until that budget expires.
  Aggregation stays the single existing JavaScript fold (`sumSessionTiming`);
  the Host only projects fields. On the local Electron seam,
  `sessionGetStatistics` (`pi-desktop/session/statistics`) answers
  `{ supported: true, rows, startsWithBoundary }`, or an explicit
  `{ supported: false }` for remote and native ids. Main maps the host
  answer exactly: success passes through unchanged; exactly
  `{ unsupportedReason: "ambiguousMessageIdentity" }`,
  `{ unsupportedReason: "legacyPackedIdentity" }`, or
  `{ unsupportedReason: "unstableSource" }` maps to `{ supported: false }`;
  an older local host converts only on the exact `-32601` + `NOT_FOUND`
  pair. An unknown reason, a malformed envelope, an IO/decode/permission/
  timeout failure, invalid parameters, and the `STALE_BOUNDARY` stale
  error never convert and never fall back — they surface to the renderer's
  error state. Only the explicit unsupported answer falls back to the
  legacy 1000/256 pager, unchanged. A duplicate row id inside a host
  response is a protocol error at validation (the host guarantees
  canonical ids); it never reaches the fold.
  Additive read; no protocol version bump and no change to the frozen
  process model.
- `session.getCompactionSource` — sidecar-only read of the durable input the
  next model-context checkpoint is derived from. It returns `{ messages,
  compactions, source }`: `messages` is the persisted logical transcript in
  message-row form (deduplicated keep-last, in transcript order), not a
  display window; `compactions` is the validated checkpoint chain only,
  oldest first (ADR 0365): a filed source-less record is isolated and
  excluded, and every record based on an invalid record is excluded with
  it, because its `baseCheckpointId` no longer names the last validated
  record. Isolation never rewrites or erases the filed lines — opening a
  session or upgrading leaves them on disk untouched, and the full raw
  `messages` remain the served history; `source` is opaque to the caller and carries `throughMessageId` (the
  durable row the snapshot ends on), `prefixDigest` (the Host's digest of the
  logical message prefix through that row), and `baseCheckpointId` (the
  checkpoint in force at that row, or null when none). `source` is null when
  the session holds no durable row to anchor a checkpoint to; the runtime
  refuses rather than inventing a boundary. A missing session is `NOT_FOUND`.
  The read optionally takes `throughMessageId`. Omitted, the reply is exactly
  `{ messages, compactions, source }`. Present, the same single snapshot —
  the same `messages`, `compactions`, and tail `source`, read at one base —
  additionally carries `anchorSource: CompactionSource | null`: the source
  computed in that snapshot at the requested boundary, with
  `throughMessageId` equal to the requested boundary, `prefixDigest` over
  the snapshot's parent-slice logical prefix through it (under the same
  scheme rules below), and `baseCheckpointId` the tail `source`'s base
  verbatim — the same snapshot's base, never an anchor-local
  re-resolution, so an anchor before the tail checkpoint's boundary still
  carries the tail base (null only when the tail base itself is null). `anchorSource` is null when the snapshot holds no usable capture
  at that boundary — an unknown row, a child row (not on the parent
  snapshot slice), an empty-string anchor, or an empty session — and a
  non-string `throughMessageId` parameter is `INVALID_PARAMS` (1002);
  nothing downgrades an anchored request to the tail shape. A checkpoint
  filed at that boundary carries `anchorSource` under the same rule as a
  tail filing (see `session.appendCompaction`). An older Host that does not
  serve `anchorSource` cannot support an anchored filing: the runtime
  fails that operation rather than falling back (ADR 0365, upgrade as a
  set). Additive read. Under ADR session-storage-delegated-histories the returned
  snapshot is main-only (parent rows) and new captures carry the
  `sha256-main-v1:` proof tag anchored at the last parent row; legacy
  `sha256:` source-bearing checkpoints keep their mixed meaning and take
  the full mixed-read slow path, never re-interpreted as main-only, and an
  unknown tag never validates on either path. Proof resolution
  (`resolve_chain_with_overlay`) accepts a filed digest matching either
  the live slice or the deduped raw derivation of the same current
  durable line: a digest captured while a covered `Task` row still read
  `running` names that row's launch bytes, and the legitimate settlement
  snapshot later replaces only that row (same `(callId, delegationId)`,
  no insert/delete/reorder), so the raw derivation is the same line in
  its pre-overlay bytes. Base-chain, through-anchor, and first-kept
  structure are still judged on the live slice; tampering with durable
  bytes changes both derivations and rejects. Capture and candidate
  verification are unchanged (no schema or algorithm change). Undo is not
  unchanged in filing: it files only against a trusted persistent snapshot
  source at its restore boundary (tail `source`, or `anchorSource` for an
  anchored boundary) and has no source-less fallback (ADR 0365).
- `session.getHandoffSummary` — Electron-main-internal read (ADR 0360):
  `{ sessionId, checkpointId, generation, throughMessageId }` → `null`
  or `{ checkpointId, generation, throughMessageId, text }`. A missing
  (non-string) id or generation is `INVALID_PARAMS` (1002). Every other
  mismatch answers `null`, including an unknown session. The host
  answers the text only when the identity validates exactly against
  durable state: that checkpoint is the requested one and a member of a
  validated projection the host already serves — first the primary
  active chain (the host's `active_compactions`: main-fast validation,
  with the full mixed read for legacy proofs — the same projection
  `session.getContextState` serves, in filing order, so every still-valid
  generation there, not only the latest, is eligible), and only when the
  primary chain does not carry the requested checkpoint, the full-live
  projection `session.get` serves its marks from (`TranscriptPreimage`
  `live_records` → `project_compactions` — the same membership that
  produced the visible mark; the fallback alone is not the root fix for
  a checkpoint filed while a delegate was running, because both
  projections validate proofs through the overlay rule above
  (`resolve_chain_with_overlay`). That fallback is a
  compatibility/security guard, not a
  widening: it reaches no arbitrary persisted record and no database
  shortcut — a record dropped as stale by that same full-live projection,
  including one an undo/restore filed after it displaced, and a source-less
  or otherwise invalid record with its dependent suffix (ADR 0365
  isolation), is absent there too — and in either chain its `details.mainHandoff`
  record is valid with `{ version: 1, generation }` equal to the
  requested generation under the shared structural rule (a legacy
  `text`, when present, must be a non-blank string and is never read),
  its filed `throughMessageId` is the requested boundary, and its
  retained tail's last message is the user-role main-handoff injection
  opening with the exact `[main-session handoff <generation>]` framing
  string, a blank line, and a non-blank payload. The returned `text`
  is that payload alone; the framing is runtime-fixed text the host
  compares exactly and never returns. Every mismatch answers `null`,
  never a partial extract. No messages,
  retained tail, summary marker, or full source crosses; one checkpoint,
  one text, or null. This method is not exposed to plugins or extensions
  (no plugin allowlist or host-service registration). Additive read; no
  protocol version bump, no schema or persisted-format change.
- `session.delete` — for an isolated session, also removes its worktree and
  branch (discarding unmerged work)
- `session.getScratchPath` — the session's scratch directory (D114), created
  on demand
- `session.getPermissionMode({ sessionId })` — the persisted per-session
  permission mode (`inherit | ask | accept-edits | auto`) read from the single
  index column, without reading or serializing the transcript. It exists for
  subagent admission in the agent sidecar, which must resolve the current
  session ceiling on every spawn/continuation: a concrete mode is the
  ceiling, `inherit` defers to the global default (`settings.get`), and the
  sidecar proxy projects the answer to `{ permissionMode }` only. A blank id
  is `INVALID_PARAMS` (1002) and an unknown or soft-deleted session is
  `NOT_FOUND` (1007), so admission fails closed instead of falling back to
  the global default. Additive read; no protocol version bump.
- `session.rename({ id, title })` trims and validates the title at the host
  boundary. It accepts 1–80 Unicode code points and returns `{ ok: boolean }`;
  blank or overlong titles are `INVALID_PARAMS`. A successful rename changes
  title metadata and marks the title source `manual`; it does not update
  `updated_at`, transcript content, message count, or historical notification
  title snapshots.
- `session.deriveTitle({ id, title })` applies the deterministic first-prompt
  fallback and returns `{ updated: boolean }`. It validates the title with the
  same 1–80 code-point rule, then writes only when the stored title is still a
  recognized placeholder whose title source is `default`. The write keeps that
  source so a title plugin can still replace the derived text, and it does not
  update `updated_at`, transcript content, or message count.
- `session.configure` — atomically persists `mode`, `providerId`, `modelId`,
  and optional `thinkingLevel` (`off|minimal|low|medium|high|xhigh|max|omit`)
  for the next pi turn; omitting/null
  `thinkingLevel` preserves the current value; invalid modes or levels return
  `INVALID_PARAMS`; mode is `plan | goal | agent` and changing any session
  configuration is allowed only while idle and without a pending/queued/running
  Plan or Goal record
- `session.moveProject({ sessionId, projectPath })` moves an idle session to a
  project and returns `{ session }` carrying the canonical project path. It
  upserts the project row and updates only `sessions.project_id` and
  `updated_at`; transcript, revisions, artifacts, notifications, and scratch
  data stay with the session. Blank ids or paths are `INVALID_PARAMS`, an
  unknown session is `NOT_FOUND`, and a session with a running turn is
  `CONFLICT` so a live agent never switches instruction roots mid-turn.
  An isolated session is refused with `WORKTREE_MOVE_UNSUPPORTED`.
  Additive RPC; no protocol version bump.
- `session.appendMessage`
- `session.saveInflightMessage` — Electron-main-only checkpoint of the
  assistant reply currently streaming, including the finished `message_end`
  snapshot: `{ sessionId, turnId?, message }`
  atomically replaces `sessions/<id>.inflight.json` (D299, D327, spec 04 §2.1).
  Returns `{ ok, saved }`; `saved` is false for a message without visible text
  or for an id that is already indexed (the final row landed first), and in the
  latter case any leftover checkpoint is removed. Non-assistant roles are
  `INVALID_PARAMS`-class failures. A `completed`/`error` `session.endTurn`
  deletes the file only when that id is already indexed.
- `session.recoverInflightMessages` — Electron-main-only post-drain sweep
  (D327). Promotes leftover checkpoints whose final row never landed,
  including `completed` turns as `complete`. Boot recovery skips completed
  leftovers so the outbox can append first. Returns `{ ok, count }`.
- `session.appendCompaction` — sidecar-only append of the newest typed
  model-context checkpoint. It requires non-empty checkpoint/summary/
  boundary ids and non-negative `tokensBefore`. Every checkpoint must carry
  the opaque `source` (or, for an anchored boundary, `anchorSource`) returned
  by `session.getCompactionSource`; a checkpoint with no `source` is refused
  with 1008 / `CONFLICT` and writes nothing, whoever the producer is, and
  the Host never invents one (ADR 0365). A checkpoint that carries a
  `source` is written conditionally; the record's `throughMessageId` must
  equal the source boundary. Under the state lock the Host recomputes the digest of the
  current logical prefix through that boundary and compares it with
  `source.prefixDigest`. It appends when the covered prefix still matches,
  including when new messages were appended after the boundary since the
  snapshot (a tail append). It refuses with 1008 / `CONFLICT` and writes
  nothing when a covered message changed, when the boundary no longer exists,
  or when the last validated record is not `source.baseCheckpointId` (a
  base change — for an anchored filing this compares against the snapshot
  tail base `anchorSource` carries, at the snapshot tail, not an
  anchor-local base). A `source` whose shape does not decode is `INVALID_PARAMS`
  (1002); a decoded `source` that no longer matches the durable line is one of
  the 1008 / `CONFLICT` refusals above, never `INVALID_PARAMS` — a missing
  `source` is a `CONFLICT` refusal, not a shape error. The current runtime
  never sends one: when the read is unavailable or returns a null `source`
  (or a null `anchorSource` for an anchored boundary) it fails the
  compaction instead of appending a source-less record. Host and Runtime
  upgrade as a set: a new Host refuses source-less appends from an older
  runtime, and a new runtime refuses to file anchored boundaries against
  an older Host that cannot serve `anchorSource`; neither side degrades to
  an anchor-only rule (the startup pairing signal is the
  `compactionProvenance` opt-in/echo on `session.get`, below; no
  protocol-version number is claimed). The call does not
  insert a
  message/search row or change the visible transcript projection. A written
  record keeps its `source`, so a later read can re-verify it. Records
  written before this contract carry none: they stay on disk untouched
  (opening or upgrading never migrates or erases them), are isolated from
  service (never the active checkpoint, a drawn divider, restored context,
  a `getCompactionSource` chain member, or a `getHandoffSummary` member),
  and cannot be restored as the original model summary or re-proven after
  the fact; the full raw messages remain served, and a rebuild whose
  installed view exceeds its budget may be refused, installing nothing.
- `session.replaceMessages` — atomic transcript rewrite (temp-file rename +
  one index transaction, D119) used by unanswered renderer smart-stop undo;
  it preserves the
  newest checkpoint only while both its boundary and optional first-kept id
  remain valid in the rewritten prefix, and it carries each surviving message's
  owning `turn_id` across the rewrite. It is only safe from a caller that owns
  the whole transcript for the duration of the call: any rewrite from a snapshot
  taken outside the RPC lock can delete a message appended in between.
  Regenerating and retrying use `session.truncateFrom` instead so the kept
  prefix never crosses the JSON-RPC pipe (ADR 0216)
- `session.truncateFrom` — host-owned suffix cut for regenerate / retry /
  edit-resend: `{ sessionId, fromMessageId?, truncateBefore? }`. Identity
  wins; an unknown `fromMessageId` is `NOT_FOUND`. Under the state lock it
  aborts a leftover running turn, archives the discarded regenerate tail
  (refreshing the stamped variant, or minting an inactive one), rewrites the
  kept prefix, and drops the in-flight checkpoint. Returns
  `{ ok, keptCount, discardedCount, abortedTurnId, revision }` where `revision`
  is the pager stamp for the upcoming user prompt, or null when the discarded
  tail has no user root. No transcript snapshot is in the request or the
  result. The cut is an interruption-recoverable publication (ADR 0366):
  a transient publication intent (binding pre/post full-record
  content chains, separate compaction chains, and the cut identity;
  minted family row ids minted once at plan time) is durable before
  the prefix publish and the index commits under a scoped
  `synchronous=FULL` before the intent is unlinked, so a crash in the
  window reopens to the published
  prefix or the intact old state — with the discarded-tail archive
  planned into the intent (oversize payloads in a synced
  content-addressed stage blob bound by digest, verified before
  any write on replay; staging/load stream in bounded chunks and
  unreferenced orphan blobs are eventually reclaimed by exact
  name with referenced/active evidence preserved — ADR 0366)
  publish (append-once: repeated replay appends nothing), and the leftover-turn
  abort deferred into the `synchronous=FULL` transaction (the abort
  settles the turn; it is never a running-turn refusal) — never
  leaking into the old state — and ambiguity fences the session
  fail-closed with no blind-reseat fallback on missing evidence;
  survivors keep their
  known exact owning `turn_id` (unknown stays unknown). Guards are
  unchanged: `PERMISSION_DENIED` only when the **first discarded**
  message carries a `session_message`. Additive on protocol v11 (ADR 0216)
- `session.deleteMessages` — the unchanged ids-only legacy delete from the
  canonical transcript: `{ sessionId, messageId }` and nothing else. A
  user target removes its turn through the row before the next
  independent top-level user; hidden child and nested user rows and
  same-turn steering user rows do not cut the turn short, and any other
  role removes only itself. Under the state lock it reads the transcript
  itself, refuses the selected range as a whole with `PERMISSION_DENIED`
  when any of its rows carries a collaboration `session_message`
  binding, and rewrites the kept rows through the same atomic path as
  `session.replaceMessages` (temp-file rename + one index transaction,
  D119), storing any regenerate family the cut drops. Returns
  `{ ok, sessionId, deletedIds, keptCount, lastSeq }`. No transcript
  snapshot crosses the process boundary in either direction, so a large
  transcript cannot hit the NDJSON line limit or the 130 s client
  deadline. An unknown session or message id is `NOT_FOUND`, a blank id
  is `INVALID_PARAMS`-class. Additive on protocol v11 (D673; desktop IPC
  routes an omitted scope here)
- `session.deleteMessageOptions` — read-only scope availability for one
  scoped-delete anchor: `{ sessionId, messageId }` and nothing else. It
  applies the same independent-top-level anchor rule as
  `session.deleteMessagesScoped` (non-user, child/nested, steering anchors
  are `INVALID_PARAMS`-class; a protected `session_message` anchor is
  `PERMISSION_DENIED`; an anchor owned by a running turn is `CONFLICT`;
  unknown session/message ids are `NOT_FOUND`) and selects availability
  from the canonical transcript with the same `turn_range_end` boundary:
  `"revision"` only when the anchor's canonical regenerate family holds
  more than one version, `"turn"` always for a valid anchor, and `"after"`
  only when rows follow the anchor turn. Returns
  `{ ok, sessionId, messageId, scopes, revisionCount, activeRevision }`
  where `activeRevision` is resolved exactly as revision deletion resolves
  it. Same-turn tool/delegate/system/compaction/steering/nested rows
  never create `"after"`. This selects ranges only; it does not promise a
  later deletion will pass the mutation-time guards. Internally a streamed
  light projection may answer when it can prove the same result; every
  doubt falls back to full transcript hydration, so the observable result
  is unchanged.
- `session.deleteMessagesScoped` — the scoped delete for an explicit
  desktop scope: `{ sessionId, messageId, scope, expectedRevision? }`.
  `scope` is required and must be `"turn"`, `"after"`, or `"revision"`;
  missing or unknown values are `INVALID_PARAMS`-class and never fall
  back to the legacy selection. The response is unchanged:
  `{ ok, sessionId, deletedIds, keptCount, lastSeq }`, and no transcript
  snapshot crosses the process boundary in either direction.
  - `"turn"` — the target's whole turn, selected by owning turn rather
    than by proximity to the next user row: the live rows of that turn
    and every stored regenerate variant of it are dropped, so no variant
    of the turn can be paged back. Later independent turns are kept. A
    hidden child steering row inside the turn does not cut the selection
    short.
  - `"after"` — the anchor turn (the turn owning `messageId`) is kept
    whole and every row after it is removed, through the end of the
    transcript. The suffix includes later independent turns and any
    different-turn orphan tail that physically follows the anchor turn.
  - `"revision"` — one variant of the target root user message's
    regenerate family. `expectedRevision` (number) is required, must be
    a positive integer, and must name the variant the caller means to
    remove; a missing or invalid value is `INVALID_PARAMS`-class, a
    non-revision request carrying it is refused the same way, and a
    mismatch is refused with `CONFLICT`, changing nothing. Only that
    variant's branch — the root's current-version tail, including rows
    that belong only to that branch's suffix — is dropped; the root row
    and the remaining variants survive.
  Scoped anchors must be independent top-level user messages; child,
  nested, steering, or non-user anchors are `INVALID_PARAMS`-class.
  Under the state lock the host reads the transcript itself and, for
  every scope, refuses the whole operation with `PERMISSION_DENIED` —
  changing nothing — when any row the scope would drop (archived variant
  rows included) carries a collaboration `session_message` binding; a
  discard that would drop a row owned by a running turn is refused with
  `CONFLICT`, also changing nothing. The rewrite itself uses the same
  atomic path as `session.replaceMessages` (temp-file rename + one index
  transaction, D119), and preserving only a
  checkpoint whose boundary remains. A regenerate family dropped by a
  `"turn"` or `"after"` cut is retired in the same index transaction that
  reseats the kept messages: its `message_revisions` rows are deleted
  with the reseat, so no dropped variant can be paged back afterward.
  (The transcript file rewrite and the index transaction are separate
  steps, as before; only the retirement itself shares the reseat
  transaction.) The legacy ids-only delete keeps its archive protocol
  unchanged: families it drops stay stored. An unknown session or message id is
  `NOT_FOUND`, a blank id is `INVALID_PARAMS`-class. A host that does
  not implement this method answers the unknown method with `-32601`
  before any mutation, so an explicit scope from a newer desktop never
  silently applies the legacy range. Additive on protocol v11 (ADR 0349)

- `session.saveRevision` — archive a regenerate branch under
  `(sessionId, rootUserId)`. With `revisionIndex`, refresh that existing
  variant's payload in place (the branch grew since it was archived) instead
  of minting a new index; the DB row keeps its identity and active flag and
  only `message_count` changes
- `session.saveActiveRevision` — archive the branch of the newest
  revision-bearing user root as its active revision and stamp that root's pager
  metadata, all under the RPC lock. The stamp rewrites one transcript line
  instead of the file, so a concurrent `session.appendMessage` survives.
  Returns `{ saved: null }` when the session owns no regenerate history.
  An already-archived active variant is refreshed, not skipped.
  Turn-completion callers use this instead of
  `session.get` + `session.replaceMessages`
- `session.listRevisions` — list linear variants for a root user family
- `session.activateRevision` — replace live transcript with `prefix + branch`
  and stamp root pager metadata. Before the switch it re-archives the live
  branch of that family from the durable transcript (refreshing the variant
  the live root's `activeRevision` stamp names, or storing a stamped but
  never-archived branch as its own variant), so nothing appended since the
  last archive is lost. When the family is present in the durable transcript,
  the prefix in front of the restored branch is taken from there rather than
  from the caller. Surviving messages keep their known exact owning
  `turn_id` — known links of the restored branch are operation
  evidence, never re-derived from the payload alone or silently
  nulled on recovery; unknown/partial archived ownership stays
  unknown and is not auto-rejected. The switch is an
  interruption-recoverable publication (ADR 0366): a transient
  publication intent binding the exact target variant, pre/post
  content chains over the full record serialization (not index
  columns), separate compaction chains, stable minted family row
  ids, and a post row-tuple proof for identical id sequences is
  durable
  before the transcript publish and the index commits under a scoped
  `synchronous=FULL` before the intent is unlinked — on **either**
  activation reseat branch (verified suffix-only or full) — so a
  crash in the window reopens to the published branch or the intact
  old state — with the switch's re-archives planned into the intent
  and appended only after the checked publish (append-once:
  repeated replay appends nothing; oversize payloads verified from
  the stage blob before any write; a mint has not flipped the live
  family yet), and the
  archive DB changes and active flip deferred into that same
  `synchronous=FULL` transaction with synced archive files in place
  first — never leaking into the old state — and ambiguity (equal
  ids/counts/metadata, a missing
  or corrupt target branch, missing intent evidence) fences the
  session fail-closed with no blind-reseat fallback. The switch has
  no scoped-discard guard today: no protected-row or running-turn
  refusal is claimed for it. Request and response shapes are
  unchanged; protocol stays v11
- `session.beginTurn({ sessionId, providerId?, modelId?, sessionMessageId? })` —
  starts one durable turn. When `sessionMessageId` is present, host-core
  atomically verifies that the queued collaboration delivery targets this
  session, rechecks its permission ceiling, claims the delivery, and binds the
  new turn to its message id. A collaboration turn cannot be started from
  caller-supplied replacement text.
- `session.queuePush` / `session.queueList` / `session.queueRemove` /
  `session.queuePrioritize` / `session.queueReorder` — the Host-owned turn queue
  (D386 / ADR 0213 / ADR 0265, schema v18); push is idempotent per principal and
  key, bounded at eight entries per session. `queuePrioritize` appends an entry
  to the end of its session's priority block (`priority = MAX + 1`) and refuses
  an already promoted entry with `CONFLICT`; `queueReorder` swaps one
  non-promoted entry with its adjacent non-promoted neighbour and reports
  `{ moved }`. Listing and delivery order is `priority ASC` for promoted entries
  followed by `position ASC` for the rest
- `session.endTurn` — atomically moves a running turn to its terminal state and
  conditionally returns the newly created notification for `completed`/`error`;
  returns no notification when `createNotification=false`, for `aborted`, or
  for an already-terminal turn. It also settles the session's in-flight reply
  checkpoint (D299): `completed`/`error` remove it; `recoverInflight: true`
  (sent when the sidecar is gone and no final row can follow) promotes a
  checkpoint whose final row never landed into the transcript as an `aborted`
  assistant message and returns it as `recovered`; a plain `aborted` (user
  Stop) leaves the checkpoint for the arriving final row to supersede
- `session.import` — atomically imports one converted session; a non-empty
  project path is normalized and upserted into `projects` before the session
  references it; returns `{ imported, skipped }`

Plugin-owned session methods are additive to protocol v11 and are called only by
Electron main after plugin permission and manifest-source checks:

- `plugin.session.import` — import one host-owned session with an idempotency
  key `(pluginId, source, externalId)`; the host generates ids and binds to a
  project only when the caller supplies an existing `projectId` created by
  `projects.create`; the historical `projectPath` remains metadata
- `plugin.session.importBatch` — bounded `skip` or all-or-nothing `fail` batch
- `plugin.session.list` / `plugin.session.get` / `plugin.session.listMessages` —
  read only the calling plugin's active imported sessions
- `plugin.session.autoTitleContext` — under Electron's `session.autoTitle`
  permission, return only the first user prompt (≤1,000 characters) and first
  assistant reply (≤500 characters) for an active `default`-titled session
- `plugin.session.setAutoTitle` — validate a title and update only when the
  expected title and `default` source still match; returns `{ updated }`
- `plugin.session.rename` — rename an owned active imported session
- `plugin.session.delete` — `trash` hides and retains the transcript; `purge`
  removes it and permits re-import
- `plugin.usage.listTurns` — keyset page of completed-turn facts (identifiers
  and token counters, never a message body) for non-deleted sessions. Gated
  in Electron main by `usage.read`. Additive; no protocol version bump.
- Successful plugin session mutations cause Electron main to emit one
  `sessionsChanged` renderer event; the renderer refreshes the session list,
  and plugins do not emit this UI synchronization event.

Host-internal session collaboration methods are additive to protocol v11 and
are called by Electron main only after the reviewed plugin gateway has checked
the plugin permission and active Agent tool invocation. They are not renderer
or general MCP operations:

- `session.collaboration.spawn` — create a bounded Agent worker session that
  inherits the source project's, thinking, and permission configuration, create
  its first `task` delivery, and return the real target `sessionId` plus the
  message record. Worker creation is limited per parent and plugin; a worker
  cannot create another worker.
- `session.collaboration.send` — enqueue a `task` or `message` delivery to an
  existing Agent session. The host binds `sourceSessionId` and `sourceTurnId`
  to the current plugin tool invocation, enforces idempotency, a target inbox
  bound, the source permission ceiling, and a bounded autonomous hop count.
- `session.collaboration.message` — read one durable delivery by message id for
  Electron's dispatch and provenance paths.
- `session.collaboration.status` / `session.collaboration.result` — return a
  bounded status/result projection without loading a complete worker
  transcript. `result` may select a delivery by `messageId` or `turnId`.
- `session.collaboration.pending` — list queued completion callbacks for the
  Electron drain; `fail` records a dispatch failure and creates the requested
  failure callback once; `settle` derives the result from the persisted turn
  and creates at most one completion callback.
- `session.collaboration.cancel` — cancel queued deliveries or interrupt their
  exact currently-bound turns while retaining the target session and history.

The ledger is durable across a host restart. A queued entry with its
`turn_queue.session_message_id` remains held for a new Agent Host controller;
an unclaimed or running delivery is marked `interrupted` by the startup fence
and is never replayed automatically. Transcript provenance is host-derived and
cannot be forged or removed by `session.appendMessage` or transcript
replacement. Steering (`UiMessage.steering`) into a claimed delivery turn is
additional human input in that session: it does not receive the delivery
origin, and a client-supplied `session_message` is stripped (D597).

The host rejects unknown roles, non-RFC3339 or non-monotonic timestamps, and
oversized/deep payloads. Tool values are sanitized for host-reserved keys. The
per-plugin rolling limits are 10 single imports, 5 batch imports, and 20
deletes per 60 seconds. P2/P3 methods are not present in protocol v11.

### Session Todo checklist

- `todos.get({ sessionId })` returns the committed checklist snapshot for a live
  Desktop session: `{ sessionId, todos, revision, updatedAt }`. Unknown or
  soft-deleted sessions return `NOT_FOUND`; native Pi sessions and blank ids are
  rejected as `INVALID_ARGUMENT`.
- `tools.execute` with `toolName: "TodoWrite"` accepts only `{ todos }` and
  replaces the complete ordered checklist. The host trims content,
  truncates overlong Unicode content at 500 characters
  with a warning, demotes later `in_progress` items to `pending`, and rejects
  more than 50 items or malformed values. The owner session and turn come from
  the trusted transport fields, never from tool arguments.
- TodoWrite is allowed only for an Agent session's own turn. Plan/Goal,
  delegated, plugin, and MCP calls receive a tool result error and do not mutate
  storage; so does a call whose session is unknown or soft-deleted, that carries
  no `turnId`, or whose `turnId` names no turn of that session. The turn's own
  state is not part of the rule: a call still in flight when its turn settled —
  completed, aborted, or left `aborted` by a restart — commits, because the
  checklist describes the session and a refused call would drop work the user
  asked for. That write never reopens the turn, settles it again, or creates a
  turn. A successful replacement advances the session revision even when
  `todos` is empty and emits `todos.changed` after the transaction commits.
  The event payload is the same complete snapshot returned by `todos.get`.
- The successful TodoWrite result carries the committed list in `todos` beside
  its existing `text`, `revision`, `summary`, and `warnings`: the row that wrote
  the checklist renders what the session holds, not what the call asked for. A
  refusal returns only `error` and `code` and carries no list. `summary.total`
  counts the items that still matter — completed plus outstanding — so a
  cancelled item is excluded from it and reported in `summary.cancelled`.
- SQLite ownership is host-core only. The renderer receives snapshots through
  Electron Main IPC, keeps them by session id, and ignores revisions older than
  or equal to the cached revision. The checklist itself is displayed from the
  tool result that committed it, so no renderer surface reads a snapshot back.
  Remote RACP sessions are local-only for this vertical slice because RACP v1
  has no Todo snapshot operation.

### Stats

- `stats.getTokenUsageHistory` — roll up completed `turns` token columns and
  `usage_json` cache/reasoning fields into local-calendar `day` / `week` /
  `month` buckets. Additive RPC; no protocol version bump. Default range is
  bounded (53 weeks / 52 weeks / 24 months). `week` uses ISO week year.
  Empty buckets in range are returned as zero rows so a calendar consumer sees a
  complete window. `session.endTurn.usage` is the durable turn total: parent
  assistant messages plus settled subagent usage, not a rewrite of
  `message.usage`. The user-facing dashboard is plugin `pi.token-insights`
  (D335 / ADR 0173), not a Settings destination.

### Plan and Goal state and approvals *(historical — removed by D670 / ADR 0343; `plans.*` RPC and `plan_approvals` rows are inert legacy)*

Both contract kinds share these methods; the optional `kind`
(`plan | goal`, default `plan` so a pre-D198 sidecar still works) selects which
contract is being negotiated.

- `plans.enter` — accepts only the active Agent turn's `sessionId`, `turnId`,
  and `toolCallId` plus the `kind`; host-core performs the mode transition to
  that kind's mode with a compare-and-swap update and emits `plans.changed`
  carrying the `kind`. An unrecognized `kind` fails with `INVALID_PARAMS`
- `plans.submit` — writes the host-owned artifact under the kind's directory and
  creates a pending proposal whose `kind` is persisted on the row
- `plans.pending` — returns only pending approval rows, the session planning
  state, and the `kind` of the contract being negotiated (the pending row's kind,
  falling back to the session's own contract mode); renderer reload does not
  extend the absolute deadline while the host remains alive and does not restore
  terminal cards
- `plans.resolve` — validates one matching approve/reject response and, for
  approval, commits the selected permission mode and `execution_state = queued`
- `plans.queuedExecutions` / `plans.claimExecution` /
  `plans.finishExecution` — consume and transition execution fields on the
  same approval row; the claimed execution reports its `kind` so the sidecar can
  select the matching execution instruction
- `plans.abort` — marks pending approval work interrupted; it never replays or
  changes an already-approved session back to its contract mode

### Scheduled tasks

- `scheduled.list` / `scheduled.create` / `scheduled.update` /
  `scheduled.delete`
- `scheduled.import` — imports task records and normalizes their persisted mode *(historical mode normalization; v25 migrates scheduled `mode` to `agentId`)*
- `scheduled.run` / `scheduled.finishRun` / `scheduled.listRuns`

The wire `ScheduledTask.mode` was a normalized projection of the durable
`config_json.mode` *(historical — v25 migrates scheduled `mode`/`operatingMode` to `agentId`)*; create, update, and import map legacy `chat` to `plan` and
default missing values to the builtin `default`. `scheduled.run` reads the selected task's
persisted mode; a `plan` or `goal` task fails with
`PLAN_REQUIRES_INTERACTIVE_SESSION` before creating a session or run. It never
uses `settings.defaultMode` as the task mode.

Canonical thinking levels at the host boundary are:

```text
off | minimal | low | medium | high | xhigh | max
```

Session summaries/details always return `thinkingLevel`. Assistant messages
may return `thinking`; host storage maps it to a canonical content block rather
than appending it to answer `content`.

### Session worktrees (ADR 0329)

Additive `worktree.*` methods; no protocol version bump. Failures use code
1025 with a `WORKTREE_*` string code.

- `worktree.probe({ projectPath })` → `{ available, uncommittedChanges }`, or
  `{ available: false, errorCode, message }` when the project cannot host
  isolated sessions (not git, no commits, detached `HEAD`, git missing or
  older than 2.29, a remote-host project — `WORKTREE_REMOTE_UNSUPPORTED`, …).
  `session.create` refuses `isolated: true` for a remote-host project with the
  same code before any session is created.
- `worktree.preview({ sessionId })` → `{ preview }` with the commits and files
  that would land and a `previewToken`. The token covers the session `HEAD`,
  the project branch tip, the conflict state, and the full content of every
  uncommitted and untracked file.
- `worktree.merge({ sessionId, previewToken })` → `{ outcome }`. A token
  that no longer matches (the session or the project branch changed) is
  `WORKTREE_CHANGED_SINCE_PREVIEW`; a dirty project is
  `WORKTREE_PROJECT_DIRTY`; a conflict is `WORKTREE_CONFLICT` and leaves the
  worktree conflicted and the project untouched. The project checkout must
  still be on the session's owner branch and the worktree on its own branch,
  checked again before every write (`WORKTREE_OWNER_BRANCH_CHANGED`,
  `WORKTREE_SESSION_BRANCH_CHANGED`); the fast-forward is bound to the exact
  commit that was checked and verified afterwards. While it runs, host-core
  holds the session's tools: it waits up to five seconds for a running tool,
  then fails with `WORKTREE_BUSY`, and queues new ones until it is done.
- `worktree.behind({ sessionId })` → `{ commits }`, project-branch commits the
  session does not have yet.
- `worktree.behindAll()` → `{ counts, statusesChanged }`: the same count for
  every isolated session keyed by session id (sessions whose count cannot be
  read are omitted), computed a few sessions at a time. Conflicted sessions
  are checked for a resolution first; `statusesChanged` asks the renderer to
  refresh its session list. The renderer reads it in the background for the
  sidebar marker.
- `worktree.sync({ sessionId })` → `{ outcome }` (`synced` with `commits`, or
  `upToDate`): "Sync from project" merges the project branch into the session
  worktree after committing pending session work, under the same tool hold
  and own-branch check as a merge. The project checkout is not touched; a
  conflict is `WORKTREE_CONFLICT`, stays in the worktree, and marks the
  session like a merge conflict.
- `worktree.pendingWork({ sessionId })` → `{ pending }`, the unmerged work a
  delete would discard.
- `worktree.setupLog({ sessionId })` → `{ setupStatus, log }`.
- `worktree.location({ sessionId })` → `{ path }`; Electron Main uses it for
  "Reveal in folder" and never forwards it to the renderer.
- `worktree.setupCommand.get({ projectPath })` → `{ command }`;
  `worktree.setupCommand.set({ projectPath, command })` → `{ ok }` (unknown
  project is `NOT_FOUND`). The command runs once in each new worktree.
- `worktree.delegate.create({ sessionId, delegationId })` → `{ worktree }` and
  `worktree.delegate.settle({ sessionId, delegationId, merge })` →
  `{ settlement }` — agent-runtime only, for `Write`/`Edit` delegates of an
  isolated session (03-tools-and-permissions §10.2). Both use a 10-minute
  transport deadline (`WORKTREE_DELEGATE_RPC_TIMEOUT_MS`) because they may
  wait for the session's tools before committing and merging.

### Tools
- `tools.list`
- `tools.execute`
- `tools.abort({ sessionId, toolCallId })` → `{ ok, found, queued, aborted }`
  cancels one call by its own identity, never by turn or tool name. Every
  `tools.execute` registers a cancellation for `(sessionId, toolCallId)` while
  it runs, so cancellation is uniform up to the first side effect: a call
  waiting for approval, a dispatch still queued, and a call already handed to
  Electron main (plugin JS or MCP execution) are all cancellable on that pair.
  Waiting and pre-dispatch work settles exactly once with
  `errorCode: TOOL_ABORTED` and `content: { error, code }`. An in-flight call is
  cooperative: cancellation reaches the plugin or MCP runtime through that
  runtime's own abort signal, while a tool that cannot observe the signal once
  it has started (an in-process filesystem operation already under way, for
  example) may still complete and report its normal result. Cancellation is not
  a rollback: work that already started stays done, and no caller may assume a
  cancelled write did not land. A second `tools.execute` for a call id that is
  still registered fails with `TOOL_BUSY` instead of running twice under one
  cancellation.
  An abort that arrives before the call begins is remembered for that exact
  pair (bounded TTL, bounded count, consumed once) and the call starts already
  cancelled instead of dispatching. A stop of an unknown or already-settled
  call reports `found: false, queued: true` and touches no other call: a newer
  call in the same session or turn is unaffected. A call whose execution lives
  outside host-core (plugin JS or an MCP call in Electron main) additionally
  reports `tools.aborted({ sessionId, toolCallId })` so its owner can abort its
  own await; that report names one call and authorizes no turn.
- A session bound to a remote workspace does not execute the tool in host-core.
  `tools.execute` emits one `tools.remoteExecute({ requestId, sessionId, turnId?,
  toolCallId, toolName, args, remoteWorkspace, timeoutMs?,
  expectedCommandShellId?, expectedCommandShellDialect? })` and waits for
  `tools.remoteComplete({ requestId, result })`; a cancel emits
  `tools.remoteAbort({ sessionId, toolCallId })` for that call whether or not
  it is still live. `turnId` is correlation and attribution only: it may be
  absent, and a call is never refused because its turn ended. Electron main's
  relay is lifecycle, not admission — local permission admission already
  happened — and it can stop only the exact `(sessionId, toolCallId)` the host
  cancelled. An abort before the dispatch leaves a bounded tombstone that
  refuses the late start; an abort during the remote await sends one remote
  abort and refuses a late success; a replaced host generation cancels its
  live remote requests and never answers for the successor's call.
- `tools.output` notifications for ordered `stdout`/`stderr` chunks

### Shells
- `commandShells.list`
- `settings.set` with a partial settings object; omitted fields are preserved,
  and a changed effective `defaultCommandShell` is accepted only when every
  session has no active turn and no pending/queued/running Plan/Goal work

Tool execution starts only after admission. Shell spawn retries transient
resource exhaustion (`EAGAIN` / `WouldBlock`) with bounded backoff, never
retries a command after it has started, and reaps timed-out children before
releasing the execution slot.
Admitted `Read`, `Glob`, `Grep`, `Write`, and `Edit` calls run their
synchronous filesystem work, including the `rg` child wait, on Tokio's blocking
pool rather than on an async worker, so a long traversal cannot delay unrelated
RPCs. The read and mutation class limits above also bound those blocking
threads. Results and error codes are unchanged; a blocking task that panics
returns `INTERNAL` instead of dropping the response.

`session.appendMessage` is idempotent by message id. An id already indexed in
another session is remapped to `{sessionId}:{id}` before the JSONL write, and
a later replay of the original id is a no-op (D444). Electron main may keep
message appends in its application-owned outbox while host-core is restarting;
the outbox flushes in order after a successful handshake and treats
`UNIQUE constraint failed: messages.id` as an ack rather than pausing the
queue. A `PERMISSION_DENIED:` append is dropped the same way so a poison head
cannot stall the FIFO (D597). An append the outbox cannot classify is retried
on a bounded backoff and then quarantined to an application-owned dead-letter
file instead of holding that head, so one refused append cannot stall every
session's writes (D656). A missing sessions row is restored from the live JSONL (or created as a
stub under the same id when the file is gone) so a queued outbox can drain
(D318). `session.delete` drops that session's outbox entries. In-flight
checkpoints never go through the outbox: a checkpoint is only meaningful
against a live host, and replaying one after the final row would be wrong.

### Permissions
- `permissions.evaluate`
- `permissions.resolve`
- `permissions.pending` (D374: open requests as Host state)
- `permissions.listSessionGrants`
- `permissions.clearSessionGrants`

### Plugins
- `plugins.list`
- `plugins.loadDev`
- `plugins.installFromPath`
- `plugins.installFromPackage` — install a `.piplug` archive after checksum
  verification
- `plugins.enable`
- `plugins.disable`
- `plugins.uninstall`
- `plugins.getPermissions`
- `plugins.grantPermissions` / `plugins.revokePermissions` — change the
  granted set; the runtime enforces the intersection of declared and granted
- `plugins.setAutoUpdate`
- `plugins.setScope` — activation scope (ADR 0056)
- `plugins.resolveExecution` — resolve which plugin tools/skills/MCP servers
  are active for a session's project before a turn starts

### Marketplace
- `market.refresh` — fetch and cache the catalog from the configured URL
- `market.search` / `market.getDetail`
- `market.install` — download, verify (`PLUGIN_INTEGRITY`,
  `PLUGIN_MARKET_*`), and install one catalog release
- `market.checkUpdates` / `market.applyUpdates`

### Providers and models
- `providers.list` / `providers.get` / `providers.create` /
  `providers.update` / `providers.delete`
- a plugin-owned row (`ownerPluginId`) is refreshed from its manifest on every
  load, so `providers.update` / `providers.delete` refuse it with a
  `PROVIDER_OWNED_BY_PLUGIN` error; only the owning plugin's lifecycle changes
  or removes it (ADR 0259)
- `providers.setSecret({ id, secretValue })` — stores or clears one provider's
  API key (`secret:provider:<id>:api_key` and the row's `secret_ref`). It is the
  write a plugin-owned row accepts: only the credential the declaration asks for
  changes, never a field the manifest owns. An empty or omitted `secretValue`
  deletes the stored key. Returns `{ provider }`, or `null` for an unknown id
- `providers.getSecret` — main/host only, never reachable from the renderer
- `providers.listModels` / `providers.cacheModels` — discovered model rows
  and their host-side cache (ADR 0027 / ADR 0134)
- `providers.testConnection`

### Agent capabilities (skills, subagents, MCP servers)
- `skills.list` / `skills.active` / `skills.read` / `skills.create` /
  `skills.update` / `skills.remove` / `skills.import` /
  `skills.setEnabled` / `skills.resetEnabled` / `skills.setScope` /
  `skills.transfer` — user skill documents (`SKILL_INVALID` on validation failure)
- `agents.list` / `agents.active` / `agents.read` / `agents.create` /
  `agents.update` / `agents.remove` / `agents.setEnabled` — user subagent documents (`SUBAGENT_INVALID`)
- `mcp.list` / `mcp.active` / `mcp.upsert` / `mcp.remove` /
  `mcp.setEnabled` / `mcp.setScope` / `mcp.transfer` — user MCP server
  definitions (`MCP_INVALID`)

`skills.transfer` and `mcp.transfer` take `{ id, from, to }`, each end a
`{ level, projectPath? }` target (`projectPath` is required for the project
level), and return `{ skill }` / `{ server }` for the document where it landed.
A transfer moves the document between the two levels rather than copying it, so
the source level stops listing the entry. A destination that already owns the
same id gives the arriving document a `-2`/`-3` id suffix; one that owns the
same display name / label, compared case-insensitively, gives it a matching
` (2)`/` (3)` display suffix. The existing entry stays untouched. Enablement
travels with the document: the source level drops every state entry for the old
id, including its project overrides, and the destination stores the value the
source was showing (a project target keeps that project's state, a global
target the global default). Naming the source's own directory as the
destination is a no-op.

`*.active` returns the entries that apply to the given project after
activation-scope filtering (`CAPABILITY_INVALID` for an unknown scope).

### Search, artifacts, keyboard
- `search.query` — legacy indexed-message hits; existing response and limit remain compatible
- `search.sessions({ query, offset? }) -> { hits, nextOffset }` — global session
  discovery with title/project metadata and indexed user/assistant text. Trimmed
  literal queries have a 500-character limit (`INVALID_ARGUMENT` above it).
  Each 30-session page includes `session`, `projectName`, `metadataMatch`, the
  full matching `messageCount`, and at most two `matches` containing
  `messageId`, `role`, `createdAt`, and a `snippet` containing the matching
  sentence or line. Long sentences are capped to a match-centered 180-character
  window, extended when needed to preserve the complete literal query.
  `nextOffset: null` marks the last page. Sort by updated time descending and
  session ID ascending; exclude soft-deleted sessions. Empty queries return no
  hits because the renderer owns its recent-session presentation.
- `search.context({ sessionId, messageId, query, direction? })` — resolve a
  stable message ID in the owning, non-deleted session's JSONL layout. Default
  `direction: "around"` returns up to 21 nearby message text projections;
  `"before"` / `"after"` returns up to 20 messages excluding the anchor. Return
  `messages`, `hasMoreBefore`, `hasMoreAfter`, `previousMatchId`, and
  `nextMatchId`. Adjacent matching IDs follow transcript sequence order and
  have no 100-message cutoff. Context comes from canonical JSONL and is capped
  at 64 Ki characters per message; the target is centered on the query. Tool
  bodies, thinking, and attachments are omitted. Missing/deleted targets return
  `NOT_FOUND`; invalid directions or identifiers return `INVALID_ARGUMENT`.
  See [ADR session-content-search](../../adr/session-content-search.md).
- `artifacts.list` — Plan/Goal checkpoint artifacts for a session
- `keyboard.setGlobalShortcut` — host-owned native fallback for the plugin
  launcher chord where Electron cannot register it

### Audit
- `audit.append`

### Notification (D117)
- `notification.list`
- `notification.markRead`
- `notification.markAllRead`
- `notification.clear`

## 4a. Notification contracts (protocol v4)

```ts
type AppNotification = {
  id: string;
  kind: "task.completed" | "task.failed";
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  errorCode?: string;
  createdAt: string; // ISO-8601 UTC
  readAt?: string | null;
};

type SessionEndTurnParams = {
  turnId: string;
  status: "completed" | "error" | "aborted";
  errorCode?: string;
  usage?: unknown;
  createNotification?: boolean; // default true; Electron supplies visibility decision
};

type SessionEndTurnResult = {
  ok: boolean; // false when the turn was missing/already terminal
  notification?: AppNotification; // omitted when no row was inserted
};

type NotificationListParams = {
  unreadOnly?: boolean; // default false
  limit?: number;       // default/max 200
};

type NotificationListResult = {
  notifications: AppNotification[]; // newest first
  unreadCount: number;               // global count, independent of filter
};
```

- `notification.markRead({ id }) -> { ok }` is idempotent. `ok=false` means
  the id does not exist; an already-read row remains successful.
- `notification.markAllRead({}) -> { ok: true }` updates every unread row in
  one transaction.
- `notification.clear({}) -> { ok: true }` deletes inbox rows only.
- `id` is the stable exactly-once key for renderer and native delivery. A
  client must discard duplicate or delayed records for an id it has already
  acknowledged/cleared; clearing the inbox never makes an old terminal turn
  eligible for insertion again. A later terminal turn receives a new id.
- No `notification.created` JSON-RPC server notification is emitted. Electron
  receives the inserted record directly from `session.endTurn`, avoiding a
  second ordering channel between terminal turn persistence and UI refresh.
- `createNotification=false` suppresses only inbox insertion; the running turn
  still reaches its requested terminal state in the same transaction. Missing
  or non-boolean values default to true so unknown/stale UI state cannot lose a
  notification.
- `sessionTitle` is the stable session-name snapshot stored with the row.
  Localized event title/body prose is derived by Electron/renderer and never
  crosses host RPC.

## 5. Tool execute contract

### `tools.execute` params

```ts
type ToolsExecuteParams = {
  sessionId: string
  turnId?: string
  toolCallId: string
  toolName: string
  args: unknown
  /** Diagnostic/request context only; never used for authorization. */
  requestedMode?: "plan" | "goal" | "agent"
  expectedCommandShellId?: CommandShellId
  /** Bash only: dialect pinned by the same runtime turn. */
  expectedCommandShellDialect?: "powershell" | "cmd" | "posix"
  /** Bash only: host default 60000; accepted override 1000..21600000. */
  timeoutMs?: number
  /** Isolated `Write`/`Edit` delegate chain id; re-roots the call to that
   * delegate's worktree (ADR 0329). Omitted for every other call. */
  delegationId?: string
}
```

`turnId` is transcript attribution, not dispatch authority. A host-bound call
is issued on its own `(sessionId, toolCallId)` identity, so a `tools.execute`
whose `turnId` names an ended turn, or carries no turn at all, still runs. No
tool name is privileged: every call goes through the same admission,
permission, dispatch, and cancellation path.

Authoritative mode and workspace resolution are session-scoped:

1. Host loads `sessionId` and resolves its persisted `project_id`/path.
2. Host reads the persisted `sessions.mode` and validates it as `plan | agent`.
   A conflicting `requestedMode` is ignored for authorization and recorded only
   as diagnostic data.
3. That path becomes the tool sandbox root for permission preview, execution,
   artifact paths, and audit context. A tool's explicit `path` may name an
   outside location only after the host applies the outside-path permission
   rule; successful external results retain an absolute canonical path.
4. The mutable `workspace.get` selection is not consulted for a valid durable
   session, so switching a retained project tab cannot redirect a background
   call.
5. A durable path-less session resolves no root and receives
   `WORKSPACE_REQUIRED` where the tool requires one. A selected project is not
   inherited.
6. Legacy calls whose session does not exist may temporarily fall back to the
   selected workspace; new renderer flows must always provide a valid
   `sessionId`.
7. A database/session-resolution error returns `INTERNAL` and fails closed;
   only a confirmed missing session may use the legacy fallback.

For `Read`/`Glob`/`Grep`/`Write`/`Edit`, the host classifies an explicit path
outside the workspace and scratch roots before the low-risk auto-allow rule.
`auto` executes it, while `ask` and `accept-edits` emit
`permissions.request`; denial or cancellation returns `TOOL_DENIED`
without executing the operation. Relative `..` and symlink escapes use the
same classification. Bash's working directory and implicit recursive walks do
not inherit this exception.

Before generic permission evaluation, host-core applied the mode policy *(historical — no contract-mode deny exists; one open harness under the normal permission policy)*:

- Plan and Goal allow `Read`, `Glob`, `Grep`, `BrowserPreview`, `Bash`, and the
  kind's submit tool (`SubmitPlan` / `SubmitGoal`) as applicable to the live
  planning state.
- Plan and Goal deny `Write`, `Edit`, every plugin tool, and unknown tools under
  all permission modes and grants. The host reads the session's **durable** mode
  for this check, so a sidecar claiming `agent` in `tools.execute` cannot widen
  it, and the `*_IN_PLAN` error codes are shared by both kinds.
- Plan and Goal `Bash` follows the resolved permission mode: `ask` and
  `accept-edits`
  emit `permissions.request`; `auto` executes without confirmation and may
  mutate. The host re-resolves the effective shell ID/dialect and requires the
  exact `expectedCommandShellId` and `expectedCommandShellDialect` before
  permission evaluation and again before spawn; it streams stdout/stderr
  separately. A configured shell may fall back to the first available platform
  shell before the turn pin is created, but execution never changes shell
  after the pin.
- Agent applies the normal registered-tool and permission policy.

The visible tool list is not the security boundary; a forged RPC call is
authorized by this host-side matrix.

### result

```ts
type ToolsExecuteResult = {
  toolCallId: string
  ok: boolean
  isError?: boolean
  content: unknown
  durationMs: number
  denied?: boolean
  errorCode?: string
  // Workspace Write/Edit results may include content.details.review. The
  // record is persisted with the tool message and is independent of Git.
  // Successful Edit and Write results on any authorized root also carry
  // content.details.editDiff, a per-call preview with the call's actual
  // +/− counts and hunks (03-tools-and-permissions.md §4c). It is a
  // discriminated union: operation "edit" pairs only with "modified",
  // "deleted", or "moved", and operation "write" pairs only with "added"
  // (a newly-created file) or "modified". The renderer also requires the
  // preview's operation to match the message's tool, so a mismatched pair
  // reads as absent. It confers no snapshot and no rollback.
  // Bash command failures preserve content.exitCode/stdout/stderr while
  // setting ok=false, isError=true, and errorCode=TOOL_FAILED.
  // The agent runtime forwards isError into the tool transcript without
  // dropping the structured content/details needed for recovery.
}
```

### 5.1 Plan and Goal submission and approval contracts *(historical — removed by D670 / ADR 0343)*

`SubmitPlan` and `SubmitGoal` are handled as host transitions before generic
tool execution. The host preserves the exact Markdown bytes in a new unique
artifact under the kind's directory before publishing the proposal.

```ts
// Identical shape for both kinds; the tool name selects the kind.
type SubmitPlanParams = {
  title: string;
  markdown: string;
  question: string;
};

type ProposalKind = "plan" | "goal";

type PlanningState = "inactive" | "planning" | "awaiting_approval";

type GlobalPermissionMode = "ask" | "accept-edits" | "auto";

type PlanApprovalAction = "approve" | "reject";

type PlanProposalStatus =
  | "pending" | "approved" | "rejected"
  | "expired" | "interrupted";

type PlanExecutionState =
  | "queued" | "running" | "completed" | "interrupted";

type PlanArtifact = {
  relativePath: string; // `.pi/plan/<unique-name>.md` or `.pi/goal/<unique-name>.md`
  sha256: string;
  sizeBytes: number;
};

type PlanProposal = {
  id: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  // Which contract this approval carries; rows written before the
  // discriminator existed read back as `plan`.
  kind: ProposalKind;
  plan: string;
  markdown: string;
  title: string;
  question: string;
  status: PlanProposalStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  errorCode?: string;
  artifact?: PlanArtifact;
  version: number;
  executionId?: string;
  executionState?: PlanExecutionState;
};

type PlanExecution = {
  id: string;
  proposalId: string;
  sessionId: string;
  // Which contract was approved; selects the sidecar's execution instruction.
  kind: ProposalKind;
  plan: string;
  title: string;
  question: string;
  artifact: PlanArtifact;
  targetPermissionMode: GlobalPermissionMode;
  state: PlanExecutionState;
};

type PlansPendingResult = {
  plans: PlanProposal[];
  state?: PlanningState;
  // The contract being negotiated: the pending row's kind, else the session's
  // own contract mode. Absent when nothing is being negotiated.
  kind?: ProposalKind;
};

type PlanResolveIdentity = {
  proposalId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  version?: number;
};

type PlanResolveRequest =
  | (PlanResolveIdentity & {
      action: "approve";
      targetPermissionMode: GlobalPermissionMode;
    })
  | (PlanResolveIdentity & { action: "reject" });

type PlanResolutionResult = {
  ok: boolean;
  proposal: PlanProposal;
  state: PlanningState;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  execution?: PlanExecution;
};
```

Host notifications:

```text
method: "plans.changed"
params: {
  sessionId: string
  state: PlanningState
  kind?: ProposalKind
  proposalId?: string
  proposal?: PlanProposal
  action?: PlanApprovalAction
  targetPermissionMode?: GlobalPermissionMode | null
  execution?: PlanExecution | null
}

type ToolsOutputParams = {
  sessionId: string
  toolCallId: string
  commandShellId: CommandShellId
  stream: CommandShellOutputStream
  chunk: string
}

method: "tools.output"
params: ToolsOutputParams
```

`plans.changed` was emitted for Plan or Goal entry, submission, resolution, *(historical — removed by D670 / ADR 0343)*
execution claim/finish, and abort. Its top-level params are exactly the fields
shown; fields not applicable to a transition are omitted, and `kind` names the
contract so the renderer can pick the right mode chip and approval copy without
inspecting the projected state. For `plans.resolve`, the
host emits `targetPermissionMode` and `execution` as JSON `null` when no value
exists. Electron forwards this notification unchanged through
the shared `IPC.event.plansChanged` renderer channel.

*(Historical — this `plans.resolve` paragraph is the pre-removal record.)* `plans.resolve` accepts only an authenticated, still-pending request whose
proposal, session, turn, tool-call, and version match. `approve` requires an
explicit permission mode and atomically commits the `plan_approvals` row to
`status = approved`, assigns `execution_id`, sets `execution_state = queued`,
sets `sessions.mode = agent`, and stores the selected
`sessions.permission_mode`; that selection is not written into app settings
as the next approval default. Ask remains the product default. The same Agent then receives a new provider
request with Agent tools.

`reject` records `rejected` and leaves the session in its contract mode (Plan or
Goal) *(historical)*. The absolute
30-minute deadline records `expired` with `PLAN_APPROVAL_TIMEOUT`. Abort, host
restart, sidecar restart, or persistence failure records `interrupted`. Before
serving RPC after startup, the host transactionally interrupts prior pending
approvals and queued/running execution states. Pending, queued, and running
work is never replayed; queued/running interruption after approval leaves the
session in Agent. The process epoch is internal and is not a wire or database
field.

### 5.2 Shell catalog

```ts
type CommandShellId =
  | "windows-powershell"
  | "windows-pwsh"
  | "cmd"
  | "git-bash"
  | "bash";

type CommandShellOption = {
  id: CommandShellId;
  label: string;
  dialect: "powershell" | "cmd" | "posix";
  available: boolean;
  isDefault: boolean;
};

type CommandShellCatalog = {
  configuredId: CommandShellId | null;
  effective: CommandShellOption | null;
  fallback: boolean;
  choices: CommandShellOption[];
};

type CommandShellOutputStream = "stdout" | "stderr";
```

`commandShells.list` returns the host discovery result. Settings writes store
only a catalog ID and reject unknown, unavailable, or wrong-platform IDs with
`COMMAND_SHELL_INVALID`. If a persisted ID later becomes unavailable, the
catalog selects the first available platform shell and sets `fallback: true`.
A Bash request includes the pinned effective ID and dialect from the same turn;
host-core rejects a changed ID or dialect with `COMMAND_SHELL_CHANGED` before
permission evaluation and before spawn. Identity is not an executable path
hash.

## 6. Permission request notification

Host may emit:

```ts
method: "permissions.request"
params: {
  requestId: string
  sessionId: string
  toolCallId: string
  toolName: string
  risk: "low" | "medium" | "high"
  argsPreview: unknown
  reason: string
}
```

Electron/UI resolves via:

```ts
method: "permissions.resolve"
params: {
  requestId: string
  decision: "allow-once" | "allow-session" | "deny"
}
```

Local permission behavior (**D636 / ADR 0310**): an unresolved request remains
pending until an explicit decision, cancellation, or host/process shutdown.
The transport does not apply a deadline to `tools.execute`; tool-specific
execution budgets still apply after approval.

`permissions.pending` returns the open requests as Host state (D374/D375):
`{ requests: PendingPermission[] }`, oldest first, optionally scoped by
`sessionId`. Each entry carries the same fields as the `permissions.request`
notification plus `createdAt`. Requests remain listed until settled. A client
that attaches after the notification was emitted reads this list and answers through the unchanged
`permissions.resolve`; the notification path itself does not change.

## 7. Error codes

JSON-RPC errors carry a numeric `code` plus `data.errorCode`, the stable
string from [08-error-codes](08-error-codes.md). Several string codes share a
numeric slot; the string is the contract, the number is transport detail.

| code | errorCode | meaning |
|---|---|---|
| 1000 | INTERNAL | unexpected host failure |
| 1001 | UNAUTHORIZED | missing/invalid handshake or capability |
| 1001 | HOST_SHUTTING_DOWN | the host is draining after EOF and refused the call |
| 1002 | INVALID_PARAMS | schema validation failed |
| 1002 | MODEL_ALIAS_TOO_LONG | provider row alias exceeds 60 code points |
| 1002 | MODEL_BINDINGS_DEGRADED | stored model bindings are unreadable; explicit model-array replacement is refused |
| 1003 | NOT_FOUND | entity missing (legacy slot, kept for old callers) |
| 1006 | RATE_LIMITED | a per-caller budget window was exhausted |
| 1007 | NOT_FOUND | entity missing |
| 1007 | SESSION_NOT_FOUND | the named session does not exist; tool requests never fall back to the global workspace |
| 1008 | CONFLICT | busy/conflict state |
| 1008 | AGENT_BUSY | the session has a running turn |
| 1009 | PLUGIN_INVALID | manifest/validation failure |
| 1010 | PLUGIN_LOAD_FAILED | enable/load failure |
| 1011 | PROTOCOL_MISMATCH | `app.handshake` protocol version mismatch |
| 1012 | PLUGIN_INTEGRITY | package checksum/signature mismatch |
| 1013 | PLUGIN_PERMISSION_DENIED | plugin lacks the permission the call needs |
| 1014 | PLUGIN_NETWORK | marketplace download/catalog fetch failed |
| 1015 | MCP_INVALID | user MCP server definition failed validation |
| 1015 | PLAN_* | every Plan/Goal checkpoint failure (`PLAN_APPROVAL_TIMEOUT`, `PLAN_APPROVAL_STALE`, `PLAN_APPROVAL_INTERRUPTED`, `PLAN_SESSION_NOT_FOUND`, `PLAN_WORKSPACE_REQUIRED`, …) shares this slot; the string code distinguishes them |
| 1016 | SKILL_INVALID | user skill document failed validation |
| 1017 | SUBAGENT_INVALID | user subagent document failed validation |
| 1018 | CAPABILITY_INVALID | agent capability root/scope setting failed validation |
| 1019 | PLUGIN_CANCELLED | the user cancelled a marketplace install while it was downloading |
| 1020 | PLUGIN_MARKET_NOT_PUBLISHED | the platform has the version and is not offering it yet |
| 1021 | PLUGIN_MARKET_ARCHIVED | the plugin was withdrawn from the platform |
| 1022 | PLUGIN_MARKET_NOT_FOUND | the platform does not have that plugin or version |
| 1023 | PLUGIN_MARKET_RATE_LIMITED | the download endpoint asked the client to wait |
| 1024 | PLUGIN_MARKET_NO_SOURCE | no distribution target can serve the package |
| 1025 | WORKTREE_* | every isolated-session worktree failure (`WORKTREE_NOT_GIT`, `WORKTREE_CONFLICT`, `WORKTREE_PROJECT_DIRTY`, `WORKTREE_MISSING`, …) shares this slot; the string code distinguishes them |
| -32029 | HOST_OVERLOADED | RPC dispatcher capacity exhausted |
| -32601 | — | unknown method |
| -32700 | — | unparseable request line |
| 1002 | LIMIT_EXCEEDED | an NDJSON request line over 64 MiB; Electron rejects the write before it reaches the pipe; if the host still sees it, the remainder of the line is drained, the reply keeps the request id when it can be peeked from the prefix, and the stdin reader keeps running |


Tool outcomes (`TOOL_DENIED`, `TOOL_TIMEOUT`, `PATH_OUTSIDE_WORKSPACE`,
`WORKSPACE_PATH_DENIED`, `WRITE_DISABLED_IN_PLAN`, `SHELL_NOT_FOUND`,
`COMMAND_SHELL_CHANGED`, …) are not JSON-RPC errors: `tools.execute` returns
`ok: false` with `errorCode` in the result (§5).

## 8. Concurrency / ordering

1. Requests may be concurrent within the dispatcher cap. Read/search tools may
   run in parallel; `Write`/`Edit` are bounded and FIFO-ordered per session,
   with at most one mutation in flight for a session.
2. Different sessions may continue concurrently across retained project tabs;
   each resolves its own project root and grants
3. Notifications may arrive anytime after handshake
4. `tools.output` preserves stdout/stderr separation and notification order;
   it is scoped to its session/tool call and has no turn or ordering fields;
   final results remain bounded
5. Abort is idempotent and shuts down the complete Bash process tree
6. Plan and Goal approval requests are proposal/session/turn/tool-call/version
   scoped;
   only one pending approval and one queued/running execution exists per
   session, and resolution is serialized by host-core
7. Startup transactionally interrupts pending approvals and queued/running
   execution states before RPC service. Late renderer responses fail closed;
   pending interruption keeps the session's contract mode and an
   already-approved queued/running interruption keeps Agent.
8. A session fork is one host-owned snapshot operation. The source transcript
   is never rewritten, and a handled child write/index failure leaves no
   visible session or orphan transcript file. A process crash follows D119's
   existing orphan-transcript recovery policy.
9. A message-scoped fork is identical except that the canonical snapshot ends
   inclusively at `throughMessageId`. It still remaps message/tool-call ids and
   creates no runtime or revision state, so later child reseed/cache state is
   isolated by the new session id.
10. A compaction source snapshot and a source-bearing append are serialized
   by the same state lock as message appends and transcript rewrites. The
   digest check and the checkpoint write are one critical section, so no
   covered message can change between them; messages appended after the
   source's boundary do not invalidate it.

## 9. Logging rules

- Never log API keys/secrets
- Tool args may be redacted in audit previews
- Every tools.execute gets trace id = `toolCallId`

## 10. Acceptance

1. Electron spawns host and completes handshake
2. health method returns ok
3. denied tool path returns `TOOL_DENIED`
4. an unresolved permission remains pending until an explicit decision or cancellation
5. switching the selected workspace from A to B does not change the tool root
   of a call issued by session A
6. Protocol v4 `session.endTurn` creates/returns exactly one notification for
   unseen completed/failed turns and none for visible-current, aborted, or
   repeated terminal updates
7. Notification list/unread/read-all/clear round-trip through host-core and
   remain bounded to the newest 200 durable rows
8. Forking an idle session produces an independently mutable child with the
   same active transcript and durable execution configuration while leaving
   the source and its regenerate revisions unchanged
9. Forking through a message excludes every later source row and rejects an
   unknown message without creating a child
10. *(historical — D670 / ADR 0343)* A forged `requestedMode` cannot authorize a tool against the durable mode;
    Plan and Goal deny Write/Edit/plugin/unknown tools and apply permission
    prompts to Bash according to `ask`/`accept-edits`/`auto`
11. *(historical — D670 / ADR 0343)* SubmitPlan and SubmitGoal write exact Markdown bytes to a unique
    `.pi/plan/*.md` or `.pi/goal/*.md` file with
    hash/size and structured title/question fields; only matching
    approve/reject responses can resolve the live `plan_approvals` row, and a
    submit tool run against the other kind fails with `PLAN_KIND_MISMATCH`
    without writing an artifact
12. *(historical — D670 / ADR 0343)* Plan and Goal expiry, abort, crash, scheduled rejection, and stale responses
    produce the documented durable statuses and events
13. Bash validates the pinned shell ID/dialect, streams stdout/stderr, enforces
    the 60s default/bounded override, and shuts down the complete process tree

## Scheduled automation tools

Agent mode advertises on-demand ScheduledTaskList, ScheduledTaskCreate,
ScheduledTaskUpdate and ScheduledTaskDelete tools. They run through
`tools.execute`, including existing permissions and audit records, and reuse
the scheduled RPC domain handlers. List is low risk; mutations require normal
approval in Ask/Accept Edits. *(Historical: Plan/Goal denied all four even under Auto — removed with contract modes.)*

The Host rechecks durable session configuration and derives project scope from the
calling session, never the foreground workspace or model-supplied paths.
Create binds that scope; list filters it; update/delete require matching scope.
Unknown fields, invalid cadence, empty title/prompt, invalid time and invalid
weekday selections are rejected before mutation. Delete refuses active runs.
Create requires title, prompt and cadence; automatic daily/weekly tasks require
a schedule. Update takes an existing ID and partial fields, preserving all
unspecified configuration. Exact local times remain supported despite the
UI's four period presets. No new DB schema or transport is introduced.

### Scheduled tasks: task-owned execution settings

Desktop create/update may save `workspacePath`, `permissionMode` and a paired
`providerId`/`modelId` on one task. Run now and automatic execution use those
values when present. Missing fields preserve legacy project capture, app-default
model resolution and permission behavior. Invalid permission values and partial
model pairs are rejected before mutation. Conversation tools do not expose these
fields and remain bound to the calling session's project. See ADR 0305.

Tasks also persist optional `thinkingLevel` using the existing session values
(including `off` and `omit`). The full Composer model/reasoning picker and
controller are reused with a task-draft configuration callback. Both manual and
automatic runs apply the saved level. Missing or cleared levels retain the
legacy `off` behavior; no database migration is required.

### Scheduled tasks: independent task dispatch

The Electron runner admits independent due tasks without awaiting another task's prompt setup. Local in-flight ownership is keyed by task ID and Host instance until setup settles; Host remains authoritative for enabled, due and overlap checks. A replaced Host's completion cannot clear its successor's local ownership. Stop prevents new polls; admitted work keeps the existing execution/failure lifecycle. Failures remain observable and the 90-second late policy is unchanged.
### Scheduled tasks: project removal and automations

Removing a project pauses its bound scheduled tasks without deleting their definitions, schedule, workspace binding or run history. Session references in history may become null when the project's conversations are removed. Already admitted task runs block removal even before a conversation turn starts. Tasks belonging to other projects and unbound legacy tasks are unaffected. Explicit resume or Run now may recreate a project from the preserved path; automatic polling cannot do so while paused.
### Scheduled tasks: legacy task maintenance

Agent tools allow title, prompt and pause updates on legacy automatic tasks without a schedule, including an echoed unchanged cadence. These edits do not arm the task or capture the foreground workspace. Explicit enabling, a cadence change or a supplied schedule still follows schedule validation. Resume requires an explicit valid schedule; Manual-to-Hourly retains its existing default interval behavior.
### Scheduled tasks: calendar intent

The optional config_json.calendarConfigured boolean distinguishes an explicitly configured Daily/Weekly calendar from Hourly's internal schedule placeholder. Without the key, legacy Daily/Weekly schedules are treated as configured; legacy Hourly schedules retain their values but require an explicit schedule when converting to Daily/Weekly. Known calendar intent survives Hourly and restart, including midnight. Clearing or replacing the calendar with a different non-calendar placeholder clears intent. This additive extension needs no table/schema migration; older versions ignore it and cannot enforce the new conversion guard. Metadata-only edits and Manual-to-Hourly remain unchanged.
### Scheduled tasks: workspace identity

Stored workspace bindings use the existing project canonicalization contract on both write and read. On Windows, slash direction, case, trailing separators and extended path prefixes do not hide a task from its own project's conversation. The distinction between missing legacy bindings and explicit null remains unchanged. Foreign-project tools cannot list or mutate bound tasks.

### Cloud configuration sync

The Host exposes the `configSync.getState`, `configSync.test`,
`configSync.configure`, `configSync.syncNow`, `configSync.pause`,
`configSync.unlock`, `configSync.approve`, `configSync.reject`,
`configSync.mapProject`, `configSync.listHistory`, `configSync.restore`,
`configSync.changePassword`, and
`configSync.disconnect` methods through the existing Electron Host bridge.
These methods operate on the Host-owned encrypted S3 vault and explicit
portable-domain adapters. Connection input uses `endpoint`, `region`, `bucket`,
`prefix`, `accessKeyId`, optional `secretAccessKey` and `sessionToken`,
`pathStyle`, and `mode: "sync" | "backup"`. The former WebDAV fields are
rejected. Omitted credential fields mean reuse for the exact connection;
an empty token clears it. Responses contain no secrets or vault keys.

`configSync.test` proves reliable conditional writes with a random temporary
object and verifies cleanup. It returns `{ ok: true, conditionalWrites: true }`
or an error, never an append-only capability result. `configure` performs the
same probe and creates or unlocks the vault without applying remote settings.

`configSync.syncNow` runs the saved mode. Sync reconciles shared, observed and
remote state before conditional publication and local application. Backup
publishes only a local snapshot to its separate head. Publication precondition
failures restart from the latest head, never an unconditional overwrite.

`configSync.syncNow` has no aggregate request deadline: the Host owns the
multi-step operation, and renderer route navigation does not cancel it. A
reopened Settings page reads the Host's current `syncing` state. Individual S3
requests remain bounded; Host shutdown is still the lifecycle boundary.

`configSync.listHistory` returns at most 30 indexed entries for the saved mode.
It returns metadata only, and is not broadcast as a `configSync.changed` state.
Sync `restore` requires `acknowledgePropagation: true` and publishes a new
shared revision. Backup restore is local only and leaves remote heads intact.
Both save a local recovery point and keep sensitive activation pending.
`changePassword` CAS-rewraps the same key; it does not revoke unlocked devices.

State responses and `configSync.changed` include `mode` and S3 connection
metadata. Approval/rejection remain digest-bound. Only the new S3 format is
supported; there is no old-data detection or migration. Disconnect removes
only current S3 credentials, keys and local sync metadata/staging; unrelated
files and remote objects remain intact. See `22-config-sync.md`.
