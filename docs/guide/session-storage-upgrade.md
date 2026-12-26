---
title: Session storage upgrade and recovery
description: Back up before the schema-28 upgrade, what changes for delegated histories, and how to restore safely.
---

# Session storage upgrade and recovery

> Applies to database schema 28 and transcript schema v2 for sessions with
> delegated (subagent) history. Read this before upgrading a profile that
> is still on schema 27.

## What changes

- Delegated rows in a session transcript are stored as small references in
  the session's `.jsonl` file, with their full bodies in a companion
  `<sessionId>.children.gen<N>.pack` files next to it. Independent sessions are
  unchanged, and a delegated history is still part of its owner session —
  it does not become a separate session.
- Conversations display and resume exactly as before: the same messages,
  in the same order, including after a restart and after a `Task(resume)`
  continuation.
- The upgrade is **one-way for older app versions**. Before this gate, an
  older app that opened a profile with the new format would silently drop
  delegated rows. The schema-28 database prevents that: an older app now
  refuses to open the profile instead of damaging it. An older app cannot
  read a schema-28 profile, and there is no automatic downgrade.

## Before you upgrade — full backup (required)

1. Quit PI-Desktop completely, so no writer holds the profile.
2. Copy the **whole profile as one set** — the database alone is not a
   restore unit:

   ```text
   <profile>/pi.sqlite (+ pi.sqlite-wal / pi.sqlite-shm if present)
   <profile>/sessions/            (every file, including .jsonl,
                                    .children.gen<N>.pack, .snapshots.jsonl,
                                    .revisions.jsonl, .inflight.json)
   <profile>/session-message-outbox.json          (if present)
   <profile>/session-message-outbox.dead-letter.json (if present)
   ```

3. Keep the copy outside the profile (for example a dated folder on another
   volume) and do not edit it in place. Confirm the copy completed before
   you start the new version: check the file count and, for
   `pi.sqlite`, that it is non-empty.
4. Never commit profile files, transcripts, or backup copies into a
   repository — they contain your conversation content.
5. The automatic `pi.sqlite.v27.bak` the upgrade keeps beside the database
   covers the database only — not transcripts or pack files — and is not a
   substitute for the full backup above.

## After upgrading

- Start the new version once against the same profile. Sessions with
  delegated history convert in place, one session at a time, on first use;
  no action is needed and nothing is re-asked.
- If a session fails to open with a storage/corruption error, stop there:
  do not delete files, do not reinstall over the profile, and do not let
  any tool "repair" it by rewriting transcript lines. Note the exact error
  and restore from your backup (below), or contact support with the error
  text.

## Restore (rollback to the pre-upgrade backup)

An older app cannot open a schema-28 profile, so rollback means restoring
the complete pre-upgrade set — never the database alone:

1. Quit every PI-Desktop process (app, host, and sidecar) so nothing can
   write during the restore.
2. Move the current profile aside intact (do not delete it; it is the only
   copy of anything created after the backup).
3. Copy the backup set back — `pi.sqlite` with its `-wal`/`-shm` siblings
   and the whole `sessions/` directory together, preserving filenames.
4. Start the older version you backed up from. Verify: your sessions list
   is present, message counts look right, and one session with delegated
   history opens with its subagent history visible.
5. If counts or files do not match the backup, stop and restore again from
   the untouched backup copy rather than editing files by hand.

No in-app restore command exists for this; the file copy above is the
supported path. Restoring discards everything written after the backup —
keep the moved-aside current profile until you have verified the restore,
in case you need to return to the newer version (which you can do simply
by switching profiles back while all writers are quit).

## What agents and scripts must not do

- Never roll a user's profile back to an older build, downgrade the
  database schema, or delete/rewrite `.children.gen<N>.pack` files or transcript
  reference lines **silently or without the user's explicit instruction**.
- Never treat a schema-28 refusal ("database schema version 28 is newer
  than supported") as an error to bypass by editing `user_version` or
  transcript headers. That refusal is protecting your delegated history.
- Never copy or move a single session `.jsonl` file without its
  `.children.gen<N>.pack` companions (when present): the references would point at
  missing bodies and the session would fail to open, by design.

## See also

- [ADR: Independent delegated histories in the owner transcript](/adr/session-storage-delegated-histories)
- [Data storage spec](/spec/03-runtime/04-data-storage)
- [Start here](/guide/index)
