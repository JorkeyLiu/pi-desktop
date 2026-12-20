# ADR 0351: Lossless continuation for parent-conversation reads

- Status: Accepted for implementation
- Date: 2026-12-20
- Deciders: PI-Desktop core
- Related: `03-runtime/02-agent-runtime.md` §5f.4,
  `03-runtime/16-tool-result-limits.md`,
  E2E-SUBAGENT-child-reads-parent-conversation
- Extends: D682; ADR 0350 (child read of the parent conversation), whose
  result-budget clauses this record supersedes. ADR 0350 remains the
  record of the read's existence, ownership, provenance, and freeze
  semantics; only its sizing/paging decision (50,000 JS characters,
  oversized-message truncation) is replaced here.

## Context

ADR 0350 bounded `ReadParentConversation` results at 50,000 serialized
JS characters and truncated a single oversized message, flagging
`contentTruncated`. Two losses followed. Content past the cut was
unrecoverable by any parameter: a long parent message — often the very
message carrying the settled decision, with the load-bearing text at its
tail — could be searched (`query` matches the full original) yet never
read to the end. And the JS-character measure understated real payload
size for CJK and astral text, so the cap's meaning drifted from the byte
budgets the rest of the system enforces (`BUDGET_SEARCH`, 128 KiB).

## Decision

1. **Versioned v2 result, byte budget.** Results carry
   `formatVersion: 2` and are capped at 131,072 UTF-8 bytes of the whole
   serialized JSON payload, including metadata, escaping, and cursor.
   The constant lives in the shared contract
   (`PARENT_CONVERSATION_RESULT_MAX_BYTES`); the legacy 50,000-character
   cap is retained only as `LEGACY_PARENT_CONVERSATION_MAX_RESULT_CHARS`
   for interpreting historical results. This is a per-tool-class budget
   in the 128 KiB class, not a global cap; no other tool changes.
2. **Lossless continuation instead of truncation.** Whole-message paging
   is unchanged in spirit (latest-first, filter before pagination,
   chronological within the page, oldest defer whole). A message that
   alone exceeds the budget is returned as sequential fragments, one per
   page, each annotated `fragment: {start, end, total}` in UTF-16 indices
   into the original content, code-point safe at both ends. Fragment
   pages never mix messages; after the last fragment, older messages
   follow. No truncation marker is inserted and no content is altered.
   `truncated`/`contentTruncated` are always `false` in v2.
3. **Opaque stateless cursor.** `nextCursor` (present exactly while
   `hasMore`) is a small versioned base64url token binding the tool
   instance's run scope, the normalized query's SHA-256 digest, and the
   page position (message offset + content offset). It is mutually
   exclusive with an explicit `offset`, may be repeated to reproduce its
   page, and accepts a changed `limit`. Decoding validates version,
   length, shape, ranges, scope, and query equality, and rejects with a
   diagnosable error. There is no cursor store, TTL, or persisted state:
   each `Task` run mints a fresh tool instance (fresh run scope), so a
   `Task(resume)` recapture automatically rejects pre-resume cursors,
   while `TaskSteer` — which never recaptures — keeps its cursors valid
   against the frozen snapshot. The cursor is not a credential; the
   spawn-frozen source closure remains the authority boundary.
4. **`nextOffset` keeps its boundary meaning.** At message boundaries it
   is the next message offset (`null` at the end). Mid-message it is
   `null`, because an offset there would imply skipping unread body;
   continuation mid-message goes through `nextCursor`.
5. **Matching stays on full originals.** `query` (literal,
   case-insensitive, untrimmed, never echoed) filters complete messages
   before pagination, so a tail hit in an oversized message surfaces and
   its fragments are followable to the end.

## Consequences

- A delegate can now always reach the tail of any parent message,
  including text that decides the task, at a bounded per-page cost it
  controls by choosing to continue.
- The shared contract module (`packages/shared/src/parent-conversation.ts`)
  gives the runtime producer and the forthcoming renderer consumer one
  budget constant and one page type; historical v1 results remain
  interpretable through the legacy constant.
- Renderer presentation of v2 (fragment/cursor metadata) is a separate
  follow-up change; this record changes no UI behavior.
- No protocol, schema, storage, or sibling-boundary changes. `Task`,
  `TaskWait`, `TaskSteer`, and `Task(resume)` semantics are unchanged
  beyond the recapture consequence above, which follows from ADR 0350's
  freeze rule.

## Alternatives

- **Raise the character cap.** Rejected: it keeps the tail-loss failure
  for sufficiently long messages and keeps the UTF-16/UTF-8 mismatch.
- **Truncate with a resumable offset parameter.** Rejected as the sole
  mechanism: a bare content offset cannot bind run scope or query, so a
  resumed/steered run would silently read a different snapshot or query
  than the page intended. The cursor carries that binding; `offset`
  remains for message-boundary paging.
- **Signed cursors.** Rejected as unnecessary machinery: the token
  authorizes nothing (the source closure does), so integrity beyond
  shape/scope/query validation buys no boundary.
- **A shared truncation framework/cap for all tools.** Rejected: budgets
  in this system are per class by design (`16-tool-result-limits.md`);
  this change deliberately does not invent a global cap.
