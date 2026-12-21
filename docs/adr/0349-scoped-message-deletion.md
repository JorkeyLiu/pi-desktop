# ADR 0349: Scoped message deletion as a backward-compatible RPC extension

- Status: Accepted for implementation
- Date: 2026-12-19
- Deciders: PI-Desktop core
- Related: `03-runtime/01-ipc-protocol.md` §7,
  `03-runtime/04-data-storage.md` §5,
  `03-runtime/06-host-rpc-protocol.md` §Sessions,
  `04-ux/08-component-spec.md`,
  E2E-CHAT-delete-turn-preserves-other-live-outputs
- Extends: D673 (host-owned message deletion bounded by message id)

## Context

`session.deleteMessages { sessionId, messageId }` (D673) selects one range:
a user target through the row before the next user row, any other role
only itself. That cannot express three operations the transcript UI
needs: removing only the current regenerate version of a turn, removing a
whole turn in every version, and removing everything after a turn. Its
next-user-row boundary also cuts a turn short at a hidden child steering
row, leaving the rest of the turn behind as an orphan tail.

## Decision

1. **The desktop IPC channel keeps an optional scope.** Electron main's
   `session/deleteMessages` still accepts
   `{ sessionId, messageId, scope?, expectedRevision? }` and returns the
   unchanged `{ ok, sessionId, deletedIds, keptCount, lastSeq }` for every
   scope. The renderer ships only the target id plus the optional scope
   fields. Electron main validates the shape strictly before the fence or
   host call: a present scope must be one of the three ranges,
   `expectedRevision` (a positive integer) is required for `"revision"`
   and rejected on every other request, and malformed input is
   `INVALID_ARGUMENT` with no fence and no host call.
2. **The host keeps the ids-only method and adds a scoped method.** When
   `scope` is omitted, Electron main calls the unchanged ids-only
   `session.deleteMessages` with only `{ sessionId, messageId }`. When
   `scope` is explicit, it calls the new
   `session.deleteMessagesScoped` with
   `{ sessionId, messageId, scope, expectedRevision? }`; that host method
   requires a valid `scope` (missing or unknown is `INVALID_PARAMS`-class)
   and never substitutes the legacy selection for a scoped request.
   Omitting scope is therefore the legacy D673 contract, and no protocol
   version bump, schema change, or RACP change is needed: the new method
   is additive inside protocol v11.
3. **An old host fails safely without touching data.** A host that has no
   `session.deleteMessagesScoped` answers the unknown method with the
   JSON-RPC unknown-method error (`-32601`). The rejection happens before
   any mutation, and because the host call failed, Electron main keeps the
   persistence outbox and session agent and reports the typed error to the
   renderer. An explicit scoped request can never be silently downgraded
   to the legacy cut by a host that ignores unknown optional fields.
4. **The legacy boundary itself is fixed; non-user single deletion is
   retained.** The ids-only legacy selection now bounds a user turn by
   reliable turn ownership: hidden child and nested user rows, and
   same-turn steering user rows, no longer cut the turn short, while the
   next independent top-level user row still ends it. A non-user target
   still removes only itself.
5. **Scopes select by turn ownership, not row proximity.** Scoped anchors
   must be independent top-level user messages; child, nested, steering,
   or non-user anchors are `INVALID_PARAMS`-class.
   - `"turn"` drops the target's whole turn, including every stored
     regenerate variant, and keeps later independent turns. A hidden
     child steering row inside the turn does not end the selection.
   - `"after"` keeps the anchor turn whole and drops every row after
     it through the end of the transcript, including a different-turn
     orphan tail that physically follows the anchor turn.
   - `"revision"` drops only the named variant's branch, including rows
     that belong only to that branch's suffix. `expectedRevision` is
     required and must match the variant being removed; a missing value
     is refused as `INVALID_PARAMS`-class and a mismatch as `CONFLICT`,
     changing nothing, so a stale caller cannot delete a variant it did
     not mean.
6. **The protected guard covers every scope.** If any row a selection would
   drop — archived variant rows included — carries a collaboration
   `session_message` binding, the whole operation is refused with
   `PERMISSION_DENIED` and nothing changes. A scoped discard that would
   drop a row owned by a running turn is refused with `CONFLICT`, also
   changing nothing. Scoped deletion is not a way around the D673 guard.
7. **Storage stays the D673 path.** Selection happens host-side under
   the RPC lock against the canonical transcript; the rewrite reuses the
   atomic temp-file rename plus one index transaction, the same
   `last_seq` reset, and checkpoint preservation rules. No transcript
   snapshot crosses JSON-RPC or IPC in either direction, and the channel
   stays local-only (`remote:` ids remain `CAPABILITY_UNAVAILABLE`).

## Consequences

- The desktop IPC surface stays one channel with an optional scope, while
  the host distinguishes the unchanged ids-only legacy method from the
  required-scope new method. Older callers and hosts fail safely instead of
  silently applying the wrong range.
- The legacy boundary fix removes the orphan tail left by hidden child or
  same-turn steering user rows for both omitted-scope and scoped deletes;
  a non-user target still deletes only itself.
- New UI actions (delete current version only on multi-version turns,
  delete this turn, delete after this turn — all from the user trash
  menu) map one-to-one onto scopes instead of growing a second desktop
  IPC channel. (Current direction: an assistant-toolbar delete-after
  entry was briefly shipped alongside the user menu and later removed —
  its label was ambiguous about whether it deleted the assistant reply
  or only later messages. The scopes and host methods are unchanged;
  deletion is offered only from the eligible top-level user row.)
- `deletedIds` in the unchanged response stays authoritative: a caller
  reconciles its window from what was actually dropped.
- The scoped journeys and the two-method routing are specified in
  E2E-CHAT-delete-turn-preserves-other-live-outputs and are not claimed
  verified until they run.

## Alternatives

- **One host method with optional scope fields.** Rejected: an older host
  ignores unknown optional fields and would apply the legacy selection to
  a scoped request, risking deletion of the wrong range. Routing explicit
  scope to a new method name makes an old host reject the call with the
  unknown-method error before touching data.
- **New RPC methods per scope.** Rejected: three more host methods would
  duplicate selection, guard, rewrite, and response handling for one
  operation that differs only in range selection; one required-scope
  method keeps a single selection boundary plus the unchanged legacy
  method.
- **Renderer-side range computation.** Rejected: the renderer cannot
  see archived variants or turn ownership authoritatively, and a
  snapshot-based delete reopens the race D673 closed.
- **Bump the protocol version.** Rejected: the legacy method is unchanged,
  the new method is additive, and omission preserves the legacy
  selection, so there is no wire break to version.
