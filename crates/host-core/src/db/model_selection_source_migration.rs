//! Schema v26 -> v27: per-session model-selection provenance.
//!
//! `sessions.model_selection_source` records where the persisted
//! `provider_id`/`model_id` pair came from: an explicit user (Composer)
//! choice (`'user'`), an agent definition's stored pin (`'agent'`), or the
//! environment default (`'default'`). It is nullable: rows written before
//! this column existed keep NULL ("automatic"), and no history rewrites run.
//! Only future configure/create writes stamp a source, and an unstamped
//! value is never treated as a user choice by consumers.
use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

fn migrate_v26_to_v27_tx(tx: &Transaction<'_>) -> Result<()> {
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'model_selection_source')",
        [],
        |row| row.get(0),
    )?;
    if !has_column {
        tx.execute_batch(
            "ALTER TABLE sessions ADD COLUMN model_selection_source TEXT
             CHECK (model_selection_source IN ('user', 'agent', 'default'));",
        )?;
    }
    tx.pragma_update(None, "user_version", 27i64)?;
    Ok(())
}

pub(crate) fn migrate_v26_to_v27(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 26)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v26_to_v27_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v26 to v27 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
