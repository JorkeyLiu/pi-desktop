# 04. Builtin Commands

## 1. Goal

Define the five first-party command palette entries available without plugins.
The same entries are available in the composer `/` menu.

Shortcut: **Cmd/Ctrl + Shift + P** (D014)

## 2. Command ID convention

```text
builtin.<domain>.<action>
```

## 3. Core builtin catalog

The builtin registry intentionally contains exactly these five commands. Plugin
commands extend the searchable command list dynamically; app navigation,
project management, settings, plugin management, and diagnostics are not
builtin command contracts.

| id | title | keywords | category | risk | behavior |
|---|---|---|---|---|---|
| `builtin.session.new` | New Task | new, chat, task | Session | low | reuse the latest empty session in the current group or create a durable empty session, then focus the composer |
| `builtin.mode.agent` | Switch to Agent | mode, agent | Session | low | reset the idle session's primary Agent to the builtin `default` (provider, model, and thinking level unchanged); with no active session, set the next-session default (`defaultAgentId`) |
| `builtin.agent.rebuildContext` | Rebuild Context | rebuild, context, reproject | Session | low | reproject the session's model context from its baseline (the latest actual compaction plus later raw rows, or the full transcript when none) as one deterministic checkpoint built by the single rebuild projection (§4); new manual requests carry no `mode`, and a `mode` supplied by an older caller is ignored (**D671**, ADR 0344) |
| `builtin.agent.undoContextRebuild` | Undo Context Rebuild (`commands.undoContextRebuild`) | undo, rebuild, context, restore | Session | low | invert the one active context rebuild by appending a deterministic `context_restore` checkpoint that restores the latest actual compaction prefix plus later raw rows (or the full transcript when none), never an older rebuild projection; available only while one rebuild is active (**D672**, ADR 0344) |

## 4. Visibility and execution rules

- The four IDs are the complete first-party registry. Removed IDs are not
  palette results and are not renderer dispatch cases; plugin commands remain
  independently discoverable.
- `New Task` uses the current project or temporary group. It selects the
  group's most recent empty session when present; otherwise it reveals the
  empty home on the first frame and creates the durable empty session. The
  action is idempotent within a group.
- `Rebuild Context` is a single direct action. No surface offers a choice
  of projection: there is no mode control, menu, slash argument, palette
  choice, shortcut choice, status choice, or error-recovery choice anywhere,
  and `/rebuild` gains no argument. New manual requests carry no `mode`;
  a `mode` still supplied by an older caller is ignored and does not select,
  refuse, or alter the projection. The command shares the idle path with
  compaction but is not refused while a turn streams: it is accepted and
  runs at the next safe turn boundary. It issues no provider request and
  appends one checkpoint recording `details.rebuildMode: "hybrid"` for
  the single projection that was installed; a later rebuild
  reprojects the raw baseline (the latest actual compaction plus later raw
  rows, or the full transcript when none), never the projection in force,
  moves the one active rebuild line instead of adding a second row, and
  undo clears it (**D671**, amended by **D672**, ADR 0344).
- The single projection splits the baseline at the latest positively
  finalized assistant answer, inclusive. History through that answer
  projects as the conversation-only message flow — every original user
  text, one reply per assistant turn including an error or partial
  answer, the `asktool` question/answer pair, and the system journal
  frame, with reasoning, process chatter, tool and delegation receipts,
  and checklist payloads omitted while a successful `Skill` pair is kept
  (runtime §5.1a). The unanswered tail after it — a prompt or turn with no
  such finalized answer yet — projects under the task-flow retention
  rules instead, and that tail stays task flow across a steer, stop,
  failure, or new task rather than being folded as an answer. With no
  positively finalized assistant answer at all, the whole baseline is
  task flow. Rows after a queued rebuild's frozen cut, or after an
  anchored rebuild's anchor, stay verbatim raw exactly once. Where an
  older record does not positively establish the split, the older
  conservative boundary is kept: the uncertain turn is not folded as a
  final answer. The projection carries no checklist state across turns,
  does not alter a delegate self-handoff checkpoint, and, when it would
  exceed the hard limit, installs nothing — it never falls back to another
  projection or to a summary.
- `Undo Context Rebuild` shares the same idle and streaming boundary. It is
  available while the one active rebuild exists, including after restart, and
  appends one checkpoint stamped `details.strategy = "context_restore"`.
  One undo restores the latest actual compaction prefix plus all raw rows after
  it (or the raw transcript when none) and clears the active rebuild, so a
  second undo is unavailable until a new rebuild. It never restores an older
  rebuild projection, rewrites the transcript, or deletes checkpoint history
  (**D672**). A successful actual compaction clears this availability; a
  failed or cancelled compaction leaves it untouched.
- `Switch to Agent` uses the same active-session configuration path as the
  Composer primary-Agent picker. It resets an idle session's `agentId` to the
  builtin `default` immediately, leaving provider, model, and thinking level
  unchanged. With no active session, it updates the persisted `defaultAgentId`
  for the next session; a running session is not changed. The former
  `builtin.mode.plan` / `builtin.mode.goal` entries are removed
  (D670 / ADR 0343) and are not renderer dispatch cases.
- The `SubmitPlan` and `SubmitGoal` model tools no longer exist
  (D670 / ADR 0343). There is no Chat mode or request-changes alias.
- The former app/project/settings/plugin/log commands remain available through
  their dedicated surfaces where applicable, but are not part of the command
  palette or the composer builtin namespace.

## 5. Execution results

Commands return:

```ts
type CommandExecutionResult =
  | { ok: true; navigation?: string; message?: string }
  | { ok: false; error: AppError }
```

## 6. Acceptance

1. The builtin registry contains exactly five unique, prefixed IDs.
2. Palette search matches each title and keyword set.
3. The Switch-to-Agent command resets an idle session's `agentId` to the
   builtin `default` immediately (or the next-session default with no active
   session); there are no Plan/Goal commands.
4. Compact works while idle and returns `AGENT_BUSY` during an active
   turn/checkpoint.
5. Removed IDs (`builtin.mode.plan`, `builtin.mode.goal`) and the legacy
   `newChat`, `openProject`, and `openSettings` dispatch aliases do not appear
   in the registry or renderer switch.
6. Rebuild is accepted during an active turn by queueing to the next safe
   boundary, appends one checkpoint recording `details.rebuildMode: "hybrid"`
   for the single projection that produced it, reports through
   the compaction event pair, never falls back to a summary or to another
   projection when over budget, and moves the one rebuild line rather than
   stacking rows. No entry point offers a projection choice, new manual
   requests carry no `mode`, and a `mode` supplied by an older caller is
   ignored.
7. Undo is accepted during an active turn by queueing to the same boundary,
   appends one `details.strategy = "context_restore"` checkpoint that restores
   the latest actual compaction prefix plus later raw rows (or the full
   transcript when none), reports through the compaction event pair, clears the
   active rebuild, and leaves a second undo unavailable until a new rebuild.
8. The single rebuild keeps every original user text verbatim. History
   through the latest positively finalized assistant answer, inclusive,
   folds each assistant turn into one reply message that carries that
   turn's answer text, including recorded error and partial text, while
   omitting reasoning and process chatter, historical generic tool and
   delegation receipts, and `TodoWrite` payloads; a successful `Skill`
   load keeps its complete call/result pair without original image bytes
   (a failed or skipped one is omitted), the successful `asktool`
   question/answer pair remains as a user-semantic exception, and image
   content keeps only the recorded `@path` reference. The unanswered tail
   after that answer projects under task-flow retention across steer,
   stop, failure, and new task; with no such answer the whole projection
   is task flow. Rows after a frozen cut or an anchor stay verbatim raw.
   `/rebuild` exposes no slash argument, a later rebuild reprojects the
   raw baseline (the latest actual compaction plus later raw rows), never
   the previous projection, and moves the same rebuild row.

## 7. Composer slash aliases (D123, ADR 0024, ADR 0106)

Builtin commands surface in the composer `/` menu through short aliases defined
in the same registry that feeds palette search
(`electron/main/builtin-commands.ts`); execution reuses the renderer switch.

| alias | palette id |
|---|---|
| `/new` | `builtin.session.new` |
| `/agent-mode` | `builtin.mode.agent` |
| `/rebuild` | `builtin.agent.rebuildContext` |
| `/undo-rebuild` | `builtin.agent.undoContextRebuild` |

Aliases share one namespace with template and plugin command names; builtin
aliases win collisions, then project templates, then user templates, then
plugin commands. Selecting an alias inserts `/alias `; sending `/new`,
`/rebuild`, or `/undo-rebuild` alone executes locally without
creating an empty prompt. The
`/agent-mode` alias also supports a prompt body: `/agent-mode <prompt>` resets
the idle session's primary Agent to the builtin `default` (or the next-session
default) and sends `<prompt>` through the normal prompt path. An alias sent
with no body remains a local switch without creating an empty transcript turn.
The prompt body remains the visible user turn; a failed dispatch does not clear
the composer draft. Former builtin aliases (`/plan-mode`, `/goal-mode`) are no
longer resolved and are handled as ordinary unknown slash text unless supplied
by another command source.

When a command completes, it clears only the submitted draft if that draft has
not been edited since submission. Any newer edit remains—even if the user
changes the text or attachments back to exactly the submitted values—including
when the user switches sessions before completion. An unchanged command draft
still clears on success; failed dispatch preserves the draft.

## 8. Composer skill entries

Active built-in, plugin, and user-owned Skills also surface in the composer `/`
menu. Their slash names use the explicit `skill:<id>` prefix while retaining
the original Skill id for send-time resolution. The menu shows each Skill's
display name and description in a separate **Skills** group after extension
commands. This group is always last; a Skill with the same unprefixed name as a
command or template remains independently addressable.

Selecting a Skill inserts `/skill:<skill-id> `. After the first token, typing `/`
offers Skills only; app commands and templates remain first-token actions.
Multiple Skills may be selected in one message. Sending keeps each validated
Skill as its own transcript chip, with ordinary prompt text between chips, and
asks the model to call the existing `Skill` tool for each id before answering.
Only Skills active for the current project are listed or accepted, so project
scope and plugin activation remain enforced at send time. If the Skill is no
longer active, its token remains literal prompt text. Unprefixed names are not
Skill aliases; existing app commands and prompt templates keep their names.
Bundled Skills are active by default and can be disabled globally in Settings
> Agent > Skills. A disabled built-in is omitted from the session and slash
catalogs; a stale direct load is rejected. This switch does not change agent
tool availability.

## 9. Ideographic comma opens the slash menu (D405)

A Chinese IME produces `、` (U+3001) where the ASCII `/` is meant, so reaching
the menu otherwise means switching input methods mid-sentence. When the composer
is empty, a committed `、` as its first character is rewritten to `/` before
trigger detection runs, and the ordinary slash menu opens with the same
insertion, filtering, and send behavior described above.

Only the first character of an empty draft is rewritten. A `、` anywhere else in
the draft is ordinary punctuation and is never touched, and the alias has no
effect on the `@` file menu.
