# ADR 0355: Retire main-session summary compaction — the hard limit stops, rebuild fixes

- Status: Accepted for implementation (narrowly amended by ADR 0357: the
  opt-in runtime-owned handoff summary request is the one re-admitted
  main-session summary path; see ADR 0357)
- Date: 2026-12-22
- Deciders: PI-Desktop core
- Related: ADR 0030/0049/0061 (checkpoint compaction), ADR 0064 (Codex shape,
  inline compaction, `new_context`), ADR 0282 (chunked summary requests),
  ADR 0299 (delegate budget protection), ADR 0302 (retained-tail fallback),
  ADR 0344 (deterministic context rebuild and undo),
  `03-runtime/02-agent-runtime.md` §5.1/§5.1a/§5.1b,
  `03-runtime/01-ipc-protocol.md` §5.4

## Context

The main session used to compact itself three ways: automatically at 90% of
the derived hard budget (prompt preflight and next turn), by retrying a
provider overflow once with a compressed context, and manually through
`/compact`. The model could also ask for a new window through the
`new_context` tool, nudged by two budget reminders. Every path generated a
model summary (or a retained-tail fallback when summarization failed) and
installed it as the session's context.

Two things changed underneath that design. First, deterministic rebuild
(ADR 0344) now reprojects the real transcript — task flow or message flow —
with no model summary at all, anchored edits and one-step undo included.
Second, the summary paths proved to be the fragile part of the runtime:
chunked summary requests, fallback windows, overflow recovery races, and
reminder lifecycles all existed to protect a mechanism whose output a
rebuild produces more faithfully from the durable rows themselves.

## Decision

- **Retire every main-session summary path.** No automatic threshold or
  next-turn compaction, no provider-overflow compressed retry, no
  `new_context` tool or budget reminders in the main session's tool catalog,
  and no `/compact` builtin command. The alternate summary/fresh-window
  strategy switch is removed with them; the runtime no longer retains a
  second, unreachable way to build a summary checkpoint.
- **Legacy compact surfaces fail explicitly.** IPC `agentCompact`, sidecar
  `agent.compact`, RACP `session/compact`, remote `agentCompact`, and
  extension `ctx.compact` stay registered for wire compatibility but reject
  with `CONTEXT_COMPACTION_RETIRED`: actionable text naming Rebuild context,
  no provider request, no session mutation, no silent no-op and no false
  success. The MCP `pi_agent_compact` operation is removed from the
  discoverable catalog instead, so nothing advertises it.
- **The true hard limit is the only guard.** Below the derived hard limit a
  turn proceeds unchanged, including above the former 90% trigger. At or
  above it — at prompt preflight (pending user message included) or next-turn
  preparation — no provider request starts and the turn ends with a
  terminal, actionable `CONTEXT_TOO_LARGE` error. Provider-reported overflow
  is terminal the same way. History and any pending user message are
  preserved; nothing retries by discarding them, and nothing rebuilds
  automatically on the user's behalf.
- **Rebuild and undo are gated only at the hard limit.** Task-flow,
  message-flow, and anchored rebuilds plus undo install through the shared
  checkpoint path and refuse only when the installed view would reach the
  hard limit — never at the retired 90% line.
- **Stored checkpoints keep working.** `summary`, `fresh_window`, and
  retained-tail fallback records still decode, replay with their normalized
  retained tails, render their rows, count toward generation, and serve as
  rebuild baselines. No record is erased, migrated, or rewritten.
- **Delegates are unchanged.** Child summarization, degradation, handoff,
  and the shared summary/budget helper modules keep their current behavior
  (ADR 0299); only the main session's paths are removed.
- **No settings toggle.** There is no user-facing switch to re-enable
  summary compaction. Rebuild is the manual remedy and is already
  discoverable from the command palette and the context inspector.

## Consequences

- A long main conversation now runs until the model's true limit instead of
  being summarized at 90%. Users who want a smaller context run
  `/rebuild` explicitly; the hard-limit error says so and loses nothing.
- Older extensions, MCP/remote clients, and scripts that call compact get a
  clear retired error with rebuild guidance instead of a summary — a
  deliberate, observable break for those callers, with the transport kept so
  the failure is explicit rather than a missing-channel error.
- The overflow-recovery and summary-generation machinery (chunking,
  fallback retention, reminder windows, strategy resolution) leaves the main
  runtime, shrinking the surface that must stay consistent with rebuild.
- Checkpoint history accumulated under the old regime remains first-class:
  replay, baselines, undo semantics, and transcript rows are preserved.
