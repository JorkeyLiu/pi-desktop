# Unreleased changes

- Sessions with subagent (delegated) history now store delegated message
  bodies more compactly, alongside the session transcript. Conversations
  look and resume exactly as before, including after a restart. This
  release also moves the profile database to schema 28: **make a full
  backup (database and session files together, with the app quit) before
  upgrading, and note that older app versions cannot open a schema-28
  profile** — rollback requires restoring that backup as one set. See
  [Session storage upgrade and recovery](/guide/session-storage-upgrade).

- A background subagent can now look back at the conversation it was
  spawned from. On demand, it can search that conversation's visible
  user and assistant text — frozen when the run started, including text
  from before a compaction; a resumed run recaptures it — in bounded
  pages of at most 50 messages, instead of working only from the brief
  it was handed. It sees plain text only: no attachments, thinking,
  tool activity, synthetic wake notices, or other subagents' rows, and
  nothing is pushed to it.
- Message deletion in the transcript now offers scoped choices from a
  user turn's trash menu: delete the current version only (multi-version
  turns, with confirmation), delete the whole turn in every version, or
  delete everything after the turn (with confirmation). Assistant turns
  carry no delete action; deletion lives only on the user turn's trash
  menu. When no scope is
  chosen, the legacy single delete keeps a non-user row to itself and a
  user turn through the next independent top-level user; its turn
  boundary is fixed so hidden child and same-turn steering rows no longer
  leave an orphan tail behind.
