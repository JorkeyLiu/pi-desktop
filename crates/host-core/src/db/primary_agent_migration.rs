//! Schema v24 -> v25: Plan and Goal are removed as product concepts.
//!
//! The `sessions.mode` column becomes the primary Agent identity `agent_id`.
//! Legacy `plan` / `goal` / `chat` values resolve to the builtin `default`;
//! rows and transcript history are preserved — only the operating-profile
//! discriminator changes meaning. App settings gain `defaultAgentId` from the
//! legacy `defaultMode`, and scheduled-task configs gain `agentId` from the
//! legacy `mode` / `operatingMode` keys. Agent ids are otherwise an open set
//! owned by the primary Agent catalog, so no value validation happens here.

use super::{create_migration_backup, now_ms, Connection, Context, Path, Result};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::Value;

pub(crate) use crate::user_primary_agents::BUILTIN_PRIMARY_AGENT_ID;

/// Historical mode word normalization for this migration's own boundary:
/// removed product modes resolve to the builtin instance, while `agent` names
/// the Agent type and is preserved as an ordinary user definition id.
fn normalize_agent_id(value: &str) -> String {
    let id = value.trim().to_lowercase();
    if id.is_empty() || matches!(id.as_str(), "plan" | "goal" | "chat") {
        return BUILTIN_PRIMARY_AGENT_ID.into();
    }
    id
}

fn migrate_sessions_to_agent_id(tx: &Transaction<'_>) -> Result<()> {
    let has_agent_id: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'agent_id')",
        [],
        |row| row.get(0),
    )?;
    if !has_agent_id {
        tx.execute_batch("ALTER TABLE sessions RENAME COLUMN mode TO agent_id;")?;
    }
    tx.execute(
        &format!(
            "UPDATE sessions SET agent_id = '{BUILTIN_PRIMARY_AGENT_ID}'
             WHERE agent_id IN ('plan', 'goal', 'chat')"
        ),
        [],
    )?;
    Ok(())
}

/// App settings: `defaultMode` becomes `defaultAgentId` with the legacy
/// mapping applied. An explicit `defaultAgentId` still wins; only its legacy
/// aliases are normalized. Returns true when the document changed.
pub(crate) fn migrate_primary_agent_settings(settings: &mut Value) -> bool {
    let Some(object) = settings.as_object_mut() else {
        return false;
    };
    migrate_primary_agent_object(object)
}

/// Object-level form for callers that already hold the map borrow.
pub(crate) fn migrate_primary_agent_object(object: &mut serde_json::Map<String, Value>) -> bool {
    let before = object.clone();
    let current = object
        .get("defaultAgentId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(normalize_agent_id);
    let legacy = object
        .get("defaultMode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(normalize_agent_id);
    if let Some(agent_id) = current.or(legacy) {
        object.insert("defaultAgentId".into(), Value::String(agent_id));
    }
    object.remove("defaultMode");
    *object != before
}

fn migrate_app_settings_to_agent_id(tx: &Transaction<'_>) -> Result<()> {
    let existing: Option<String> = tx
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = existing else {
        return Ok(());
    };
    let mut settings = serde_json::from_str::<Value>(&raw)
        .with_context(|| "app settings JSON is malformed during migration")?;
    if !settings.is_object() {
        return Err(anyhow::anyhow!(
            "app settings JSON must be an object during migration"
        ));
    }
    if migrate_primary_agent_settings(&mut settings) {
        tx.execute(
            "UPDATE kv SET value_json = ?1, updated_at = ?2
             WHERE ns = 'app' AND key = 'app'",
            params![settings.to_string(), now_ms()],
        )?;
    }
    Ok(())
}

fn migrate_scheduled_configs_to_agent_id(tx: &Transaction<'_>) -> Result<()> {
    let scheduled: Vec<(String, String)> = {
        let mut stmt = tx.prepare("SELECT id, config_json FROM scheduled_tasks")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (id, raw) in scheduled {
        let mut value = serde_json::from_str::<Value>(&raw)
            .with_context(|| format!("scheduled task '{id}' config_json is malformed"))?;
        let Some(object) = value.as_object_mut() else {
            return Err(anyhow::anyhow!(
                "scheduled task '{id}' config_json must be an object"
            ));
        };
        let before = object.clone();
        let legacy = object
            .get("agentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(normalize_agent_id)
            .or_else(|| {
                object
                    .get("mode")
                    .or_else(|| object.get("operatingMode"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(normalize_agent_id)
            })
            .unwrap_or_else(|| BUILTIN_PRIMARY_AGENT_ID.into());
        object.insert("agentId".into(), Value::String(legacy));
        object.remove("mode");
        object.remove("operatingMode");
        if *object != before {
            tx.execute(
                "UPDATE scheduled_tasks SET config_json = ?1, updated_at = ?2 WHERE id = ?3",
                params![value.to_string(), now_ms(), id],
            )?;
        }
    }
    Ok(())
}

fn migrate_v24_to_v25_tx(tx: &Transaction<'_>) -> Result<()> {
    migrate_sessions_to_agent_id(tx)?;
    migrate_app_settings_to_agent_id(tx)?;
    migrate_scheduled_configs_to_agent_id(tx)?;
    tx.pragma_update(None, "user_version", 25i64)?;
    Ok(())
}

pub(crate) fn migrate_v24_to_v25(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 24)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v24_to_v25_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v24 to v25 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_maps_legacy_modes_to_builtin() {
        for legacy in ["plan", "goal", "chat", " Plan ", "", "  "] {
            assert_eq!(normalize_agent_id(legacy), BUILTIN_PRIMARY_AGENT_ID);
        }
        assert_eq!(normalize_agent_id("Co-Pilot"), "co-pilot");
        // The Agent type word is an ordinary user id, never an alias.
        assert_eq!(normalize_agent_id("agent"), "agent");
    }

    #[test]
    fn settings_migrate_default_mode_to_default_agent_id() {
        let mut settings = serde_json::from_str::<Value>(r#"{"defaultMode": "plan"}"#).unwrap();
        assert!(migrate_primary_agent_settings(&mut settings));
        assert_eq!(
            settings["defaultAgentId"],
            Value::String(BUILTIN_PRIMARY_AGENT_ID.into())
        );
        assert!(settings.get("defaultMode").is_none());
        // Second run is a no-op.
        assert!(!migrate_primary_agent_settings(&mut settings));
    }

    #[test]
    fn settings_keep_explicit_default_agent_id() {
        let mut settings = serde_json::from_str::<Value>(
            r#"{"defaultAgentId": "researcher", "defaultMode": "goal"}"#,
        )
        .unwrap();
        assert!(migrate_primary_agent_settings(&mut settings));
        assert_eq!(
            settings["defaultAgentId"],
            Value::String("researcher".into())
        );
        assert!(settings.get("defaultMode").is_none());
    }
}
