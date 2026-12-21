use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// Registry of git worktrees that host-core created for isolated sessions and
/// their Write/Edit delegates (ADR 0329).
///
/// `session_id` uses `ON DELETE SET NULL`, not `CASCADE`: a session removed by
/// any path leaves an orphan row that the cleanup pass turns into a link-safe
/// removal of the directory and branch. A cascade would drop the only record
/// of a worktree that still exists on disk.
///
/// Shared verbatim by the fresh schema and the v23 -> v24 migration;
/// `IF NOT EXISTS` keeps a second run harmless.
pub(crate) const WORKTREE_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS worktrees (
  id             TEXT PRIMARY KEY,
  session_id     TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  delegation_id  TEXT,
  path           TEXT NOT NULL UNIQUE,
  -- Canonical common git directory: serialization key, and where branches are
  -- deleted after the worktree directory is gone.
  common_dir     TEXT NOT NULL,
  -- Project directory relative to the repository top level ('' at the top).
  prefix         TEXT NOT NULL DEFAULT '',
  branch         TEXT NOT NULL,
  owner_branch   TEXT NOT NULL,
  status         TEXT NOT NULL
                 CHECK (status IN ('creating', 'active', 'conflict', 'merged', 'missing')),
  setup_status   TEXT
                 CHECK (setup_status IS NULL
                        OR setup_status IN ('none', 'running', 'ok', 'failed')),
  setup_log      TEXT,
  port_base      INTEGER,
  -- Set only on a worktree revived from lineage for a descendant's
  -- independent resume (schema v26): its settle is cascaded into by the
  -- descendant's settle, because no model run owns it any more.
  revived_from_lineage INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_session_delegation
  ON worktrees(session_id, IFNULL(delegation_id, ''))
  WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_port_base
  ON worktrees(port_base) WHERE port_base IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_worktrees_orphans
  ON worktrees(updated_at) WHERE session_id IS NULL;
"#;

fn migrate_v23_to_v24_tx(tx: &Transaction<'_>) -> Result<()> {
    let has_setup_command: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('projects')
                       WHERE name = 'worktree_setup_command')",
        [],
        |row| row.get(0),
    )?;
    if !has_setup_command {
        tx.execute_batch("ALTER TABLE projects ADD COLUMN worktree_setup_command TEXT;")?;
    }
    tx.execute_batch(WORKTREE_DDL)?;
    tx.pragma_update(None, "user_version", 24i64)?;
    Ok(())
}

/// Durable evidence that a delegate worktree retired by a successful settle
/// (merged, or nothing to merge) actually landed on its owner branch
/// (schema v26). A retired delegating parent (ADR 0353) leaves no live row
/// and no branch, so without this tombstone a later independent resume of
/// its completed leaf cannot tell a clean retirement from an abnormal
/// deletion. Only a verified successful settle writes a row — never a
/// cancellation, conflict, or failed merge — and a v25 upgrade creates the
/// empty table without fabricating proof for rows deleted before it
/// existed. `session_id` cascades with the session; the discard path
/// (`remove_session_worktrees`) deletes the rows explicitly.
///
/// `source_commit` is the delegate branch tip at settle time and
/// `target_commit` the owner-branch tip that was verified to contain it.
/// Revival re-verifies both against git before trusting the row.
pub(crate) const WORKTREE_LINEAGE_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS worktree_lineage (
  session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  delegation_id       TEXT NOT NULL,
  owner_delegation_id TEXT,
  branch              TEXT NOT NULL,
  owner_branch        TEXT NOT NULL,
  common_dir          TEXT NOT NULL,
  prefix              TEXT NOT NULL DEFAULT '',
  path                TEXT NOT NULL,
  source_commit       TEXT NOT NULL,
  target_commit       TEXT NOT NULL,
  outcome             TEXT NOT NULL CHECK (outcome IN ('merged', 'no_changes')),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (session_id, delegation_id)
);
CREATE INDEX IF NOT EXISTS idx_worktree_lineage_branch
  ON worktree_lineage(session_id, branch);
"#;

fn migrate_v25_to_v26_tx(tx: &Transaction<'_>) -> Result<()> {
    let has_revived: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('worktrees')
                       WHERE name = 'revived_from_lineage')",
        [],
        |row| row.get(0),
    )?;
    if !has_revived {
        tx.execute_batch(
            "ALTER TABLE worktrees ADD COLUMN revived_from_lineage INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    tx.execute_batch(WORKTREE_LINEAGE_DDL)?;
    tx.pragma_update(None, "user_version", 26i64)?;
    Ok(())
}

pub(crate) fn migrate_v25_to_v26(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 25)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v25_to_v26_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v25 to v26 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(crate) fn migrate_v23_to_v24(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 23)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v23_to_v24_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v23 to v24 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
