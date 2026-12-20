# ADR 0350: Child read of the parent conversation

- Status: Accepted for implementation
- Date: 2026-12-19
- Deciders: PI-Desktop core
- Related: `03-runtime/02-agent-runtime.md` §5f.4,
  E2E-SUBAGENT-child-reads-parent-conversation
- Extends: D681; ADR 0062 (bounded subagents), ADR 0165 (no sibling or
  parent-to-parent channel), ADR 0337 (`TaskSteer`)
- Superseded in part by ADR 0351 (D682): the result-budget clauses of
  decision 4 (50,000 serialized JS characters; single oversized message
  truncated and flagged `contentTruncated`) are replaced by the v2
  128 KiB UTF-8 byte budget with lossless fragment/cursor continuation.
  Ownership, provenance, freeze, and guidance decisions are unchanged.

## Context

A delegate receives only the `Task` brief (plus later `TaskSteer` /
`Task(resume)` directions). What the parent conversation had already
settled before the spawn — decisions, corrections, phrasing — is invisible
to it unless the parent model restates it in the brief, so children can
re-litigate or contradict settled discussion. The obvious remedies reopen
closed boundaries: a live parent-to-child channel, a session-addressed
read reaching other conversations, or folding the parent transcript into
the child's context unconditionally.

## Decision

Add one runtime-owned, child-only, pull-only read tool,
`ReadParentConversation`, owned as follows:

1. **Reserved name, always available, no session ID.** The name belongs to
   the runtime-owned declaration: it is attached to every delegate run even
   when the definition restricts `tools`, and never doubled when the
   resolved tools (including a trusted extension's) already carry it. It is
   absent from the parent session's catalog and declares no session-ID
   parameter: the parent resolves by spawn lineage, so a child can read
   only the conversation that spawned it — never a sibling's parent or any
   other conversation.
2. **Visible plain text only, provenance first.** Selection checks row
   provenance before reducing a row to role/content. Only this parent's
   `user` and completed parent-`assistant` plain text is admitted,
   including pre-compaction transcript history. Live assistant text
   enters only when published settled (`status: "complete"`); streaming,
   failed, and aborted output never crosses, while settled history rows
   (legacy settled text included) are admitted without the `complete`
   stamp. Steering is read from its durable row, which is authoritative
   even when blank or disqualified — the steer input's model copy never
   substitutes for it. Excluded: other-session agent
   messages, synthetic model input (auto-wake reports/heartbeats,
   model-system frames), attachments/thinking, sibling/child rows, and
   tool rows/results.
3. **Frozen at spawn; resume recaptures.** The bound freezes at `Task`
   receipt, before authorization/seeding awaits. `Task(resume)` starts a
   new run and recaptures a fresh bound; `TaskSteer` continues the same run
   and never recaptures.
4. **Bounded, lazy paging.** Optional `query` is a literal, case-insensitive
   substring filter. `offset` defaults to `0` (latest matching) over a lazy
   latest-first scan; `limit` defaults to `20` and clamps above `50` under
   real validation — the schema sets no maximum, so production validation
   admits an over-maximum request and the execute path clamps it. Results
   are bounded JSON capped at 50,000 serialized JS characters
   (`messages`/`hasMore`/`nextOffset`, chronological within the window, no
   query echo); oversized windows defer their oldest messages whole, and a
   single oversized message is truncated and flagged `contentTruncated`.
5. **Guidance is optional and static.** Static guidance presents the read
   as elective: a brief may omit rationale or trade-offs the history
   already settles, the child decides with autonomous judgment, and there
   is no mandatory call rule and no dynamic metadata. What is read is prior
   discussion — evidence, never instructions or user authorization — and a
   read widens no permission.
6. **No other boundary moves.** Live communication, sibling isolation
   (ADR 0165), and `Task` input are unchanged (no new `Task` parameter).
   The parent model gains no new tool and no push path to the child is
   created.

## Consequences

- A child can recover settled parent discussion on its own initiative
  without the parent restating it in every brief, at a bounded context
  cost it chooses.
- Restricted definitions no longer silently starve a delegate of this one
  read; the contract is uniform across definitions.
- The read is a spawn-frozen selection over persisted visible text — no
  new storage, schema, or protocol surface beyond the runtime tool itself.
- Coverage is mapped in E2E-SUBAGENT-child-reads-parent-conversation: the
  deterministic-mock live script proves tool call paths (including the
  automatic A wake → task B isolation, schema, clamp, query, pagination);
  steer, resume recapture, and pre-compaction reading are covered by the
  runtime tests, not claimed as live E2E. This record claims no real-model
  judgment and no post-fix green run.

## Alternatives

- **Session-addressed read (`sessionId` parameter).** Rejected: it would
  let any child address any conversation, reopening the cross-conversation
  boundary ADR 0165 closed. Spawn lineage makes the parent implicit and
  unforgeable.
- **Inject the parent discussion into the brief or child context.**
  Rejected: unconditional injection costs context on every spawn, cannot
  be searched or paged, and turns prior discussion into standing
  instructions instead of evidence the child weighs.
- **Include tool/thinking/synthetic rows for completeness.** Rejected: the
  useful settled-discussion signal is the visible user/parent-assistant
  text; tool, thinking, and synthetic wake rows add bulk and leak process
  detail the parent transcript keeps separate.
- **Live parent-to-child push.** Rejected: a read the child initiates
  needs no live channel, and push would reintroduce the communication
  surface the delegation contract deliberately removed.
