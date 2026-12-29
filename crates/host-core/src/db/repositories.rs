use super::*;

pub(crate) const OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE: &str = "planApprovalPermissionMode";

pub(crate) fn strip_obsolete_plan_approval_permission_mode(value: &mut Value) -> bool {
    value
        .as_object_mut()
        .and_then(|object| object.remove(OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE))
        .is_some()
}

const PROJECT_MEMORY_NAMESPACE: &str = "projectMemory";
pub(crate) const MAX_PROJECT_MEMORY_BYTES: usize = 32 * 1024;

pub(crate) fn normalize_project_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut normalized = trimmed.replace('\\', "/");
    // Strip the forward-slash form of the Windows extended-length prefix
    // (`//?/C:/...` → `C:/...`) which older versions stored in the DB.
    if normalized.starts_with("//?/")
        && normalized.len() >= 7
        && normalized.as_bytes()[5] == b':'
        && normalized.as_bytes()[6] == b'/'
    {
        normalized = normalized[4..].to_string();
    }
    while normalized.len() > 1
        && normalized.ends_with('/')
        && !normalized
            .strip_suffix('/')
            .is_some_and(|prefix| prefix.ends_with(':'))
    {
        normalized.pop();
    }
    Some(normalized)
}

/// Canonical storage spelling of a project path: resolve symlinks when the
/// directory exists (matching `WorkspaceState::set`), then normalize
/// separators/trailing slashes.
pub(crate) fn canonical_project_path(path: &str) -> Option<String> {
    if path.starts_with(super::REMOTE_PROJECT_PREFIX) {
        return normalize_project_path(path);
    }
    let canonical = std::path::Path::new(path).canonicalize().ok().map(|p| {
        let s = p.to_string_lossy().to_string();
        // Strip Windows extended-length prefix `\\?\X:\...` → `X:\...`
        #[cfg(windows)]
        {
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                if rest.len() >= 3 && rest.as_bytes()[1] == b':' && rest.as_bytes()[2] == b'\\' {
                    return rest.to_string();
                }
            }
        }
        s
    });
    normalize_project_path(canonical.as_deref().unwrap_or(path))
}

pub(crate) fn project_display_name(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace")
        .to_string()
}

/// Upsert a projects row by raw path on any connection (used by live code and
/// the v1 migration alike). Returns None for blank paths.
pub(crate) fn upsert_project_row(conn: &Connection, raw: &str, touch: bool) -> Result<Option<i64>> {
    let Some(path) = canonical_project_path(raw) else {
        return Ok(None);
    };
    let name = project_display_name(&path);
    let now = now_ms();
    let mut stmt = conn.prepare_cached(
        "INSERT INTO projects (path, name, created_at, last_opened_at)
         VALUES (?1, ?2, ?3, ?3)
         ON CONFLICT(path) DO UPDATE SET
           last_opened_at = CASE WHEN ?4 THEN excluded.last_opened_at
                                 ELSE projects.last_opened_at END
         RETURNING id",
    )?;
    let id: i64 = stmt.query_row(params![path, name, now, touch], |r| r.get(0))?;
    Ok(Some(id))
}

/// What one `mark_pending_intent_evidence` call changed, so a
/// pre-publication abort can undo exactly its own install without
/// disturbing any older or foreign pending mark (see
/// `Database::undo_pending_intent_mark`).
pub(crate) enum PendingMarkOwnership {
    /// This call created the pending entry holding `Loaded`.
    NewEntry(crate::transcripts::scoped_intent::Loaded),
    /// This call filled a pre-existing payload-less tracked slot;
    /// undo restores the slot instead of deleting the older mark.
    EmptySlot(crate::transcripts::scoped_intent::Loaded),
    /// The entry already held (foreign) evidence, or no install
    /// happened; undo is a no-op.
    NotOwned,
}

impl Database {
    pub fn open_in_dir(data_dir: &Path) -> Result<Self> {
        Self::open(&data_dir.join("pi.sqlite"))
    }

    /// Open a specific database file, bootstrapping the latest schema on a
    /// fresh file. A pre-v7 file is archived and replaced by a fresh one
    /// (D119 breaking reset — content moved to transcript files, no data
    /// migration); files with an unknown newer schema fail.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let data_dir = match path.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
            _ => std::path::PathBuf::from("."),
        };
        let conn = Connection::open(path).context("open sqlite")?;
        conn.execute_batch(
            r#"
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16000;
        PRAGMA trusted_schema = ON;
        "#,
        )?;
        // rusqlite's default plan cache is 16 statements and its eviction is
        // LRU, while this crate prepares well over a hundred distinct ones. The
        // write path alone runs four lookups per appended message, and an
        // evicted plan is a fresh `sqlite3_prepare` — a parse of the SQL text
        // and a query-plan search on the thread that holds the single
        // `Mutex<AppState>`. 128 keeps the hot paths resident with a bounded,
        // per-connection cost.
        conn.set_prepared_statement_cache_capacity(128);
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        match version {
            0 => {
                let has_tables: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'",
                    [],
                    |r| r.get(0),
                )?;
                if has_tables > 0 {
                    return Err(anyhow!(
                        "database {} has tables but no schema version; refusing to touch it",
                        path.display()
                    ));
                }
                // auto_vacuum must be set before the first table exists.
                conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")?;
                let tx = conn.unchecked_transaction()?;
                tx.execute_batch(SCHEMA_LATEST)?;
                tx.execute_batch(PLAN_APPROVALS_SCHEMA)?;
                tx.execute_batch(crate::session_collaboration::SCHEMA)?;
                tx.execute_batch(WORKTREE_DDL)?;
                tx.execute_batch(WORKTREE_LINEAGE_DDL)?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
                tx.commit()?;
            }
            7 => {
                // v7 is the oldest in-place migration; back it up like every
                // later step so a failed rewrite never leaves a file with no
                // pre-migration copy.
                let backup = create_migration_backup(&conn, path, 7)?;
                migrate_v7_to_v8(&conn).with_context(|| {
                    format!(
                        "apply schema v7 to v8 migration; backup {} remains",
                        backup.display()
                    )
                })?;
                migrate_v8_to_v15(&conn, path)?;
            }
            8 => {
                migrate_v8_to_v15(&conn, path)?;
            }
            9 => {
                migrate_v9_to_v15(&conn, path)?;
            }
            10 => {
                migrate_v10_to_v15(&conn, path)?;
            }
            11 => {
                migrate_v11_to_v15(&conn, path)?;
            }
            12 => {
                migrate_v12_to_v15(&conn, path)?;
            }
            13 => {
                migrate_v13_to_v15(&conn, path)?;
            }
            14 => {
                migrate_v14_to_v15(&conn, path)?;
            }
            15 => {}
            16 => {}
            17 => {
                migrate_v17_to_v18(&conn, path)?;
            }
            18 => {
                migrate_v18_to_v19(&conn, path)?;
            }
            19 => {
                migrate_v19_to_v20(&conn, path)?;
            }
            20 => {
                migrate_v20_to_v21(&conn, path)?;
            }
            21 => {
                crate::db::migrations::migrate_v21_to_v22(&conn, path)?;
            }
            22 => {
                migrate_v22_to_v23(&conn, path)?;
            }
            23 => {
                migrate_v23_to_v24(&conn, path)?;
            }
            24 => {
                migrate_v24_to_v25(&conn, path)?;
            }
            25 => {
                migrate_v25_to_v26(&conn, path)?;
            }
            26 => {
                migrate_v26_to_v27(&conn, path)?;
            }
            27 => {
                migrate_v27_to_v28(&conn, path)?;
            }
            legacy @ 1..=6 => {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                drop(conn);
                archive_legacy_db(path, legacy)?;
                return Self::open(path);
            }
            SCHEMA_VERSION => {}
            other => {
                return Err(anyhow!(
                    "database schema version {other} is newer than supported {SCHEMA_VERSION}"
                ));
            }
        }
        // Each post-match step stamps the version it produces rather than the
        // latest constant, so a second step can follow it in the same launch.
        let mut migrated_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if migrated_version == 15 {
            super::session_collaboration_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 16 {
            super::plugin_providers_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 17 {
            migrate_v17_to_v18(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 18 {
            migrate_v18_to_v19(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 19 {
            migrate_v19_to_v20(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 20 {
            migrate_v20_to_v21(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 21 {
            crate::db::migrations::migrate_v21_to_v22(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 22 {
            migrate_v22_to_v23(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 23 {
            migrate_v23_to_v24(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 24 {
            migrate_v24_to_v25(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 25 {
            migrate_v25_to_v26(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 26 {
            migrate_v26_to_v27(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 27 {
            migrate_v27_to_v28(&conn, path)?;
        }
        let db = Self {
            conn,
            data_dir,
            scoped_certs: std::sync::Mutex::new(std::collections::HashMap::new()),
            fenced_sessions: std::sync::Mutex::new(std::collections::HashSet::new()),
            pending_intents: std::sync::Mutex::new(std::collections::HashMap::new()),
        };
        db.boot_maintenance()?;
        crate::session_collaboration::recover(&db)?;
        // Scoped-delete intent discovery and crash-window replay run
        // last inside open: intent filenames are scanned once here,
        // after boot/collaboration maintenance, before any AppState
        // inflight sweep can read an index the published transcript
        // has moved past. Later operations never rescan the directory;
        // they use this connection's tracked pending/fenced sets plus
        // an exact-path check for the one session they target.
        crate::sessions::recover_scoped_intents_at_open(&db);
        Ok(db)
    }

    /// Current certificate counters, or `None` on any read failure
    /// (treated as invalidation, never as trust).
    pub(crate) fn cert_counters(&self) -> Option<super::model::CertCounters> {
        Self::cert_counters_on(&self.conn)
    }

    /// Certificate counters sampled on an arbitrary connection or
    /// transaction handle. Two uses: inside the committing `BEGIN
    /// IMMEDIATE` transaction, the sample pins the external-write
    /// fences (`data_version`/`schema_version`) and the counter
    /// baseline a commit is revalidated against; immediately after
    /// that transaction's successful COMMIT (inside the guard, before
    /// any other work), the sample is the settled token — it already
    /// includes the commit's own deferred FTS flush, so the plant can
    /// require exact equality with no guessed bound.
    pub(crate) fn cert_counters_on(conn: &Connection) -> Option<super::model::CertCounters> {
        let total_changes: i64 = conn
            .query_row("SELECT total_changes()", [], |row| row.get(0))
            .ok()?;
        let data_version: i64 = conn
            .query_row("PRAGMA data_version", [], |row| row.get(0))
            .ok()?;
        let schema_version: i64 = conn
            .query_row("PRAGMA schema_version", [], |row| row.get(0))
            .ok()?;
        Some((total_changes, data_version, schema_version))
    }

    /// Plant a certificate for `session_id` under `source_stamp` iff
    /// the current counters exactly equal the settled token captured
    /// inseparably with the committing transaction's COMMIT (see
    /// `ImmediateGuard::commit`). Exact equality over all three
    /// counters: any same-connection write (`total_changes`, direct
    /// FTS shadow writes included) or external commit/DDL
    /// (`data_version`/`schema_version`) landing between COMMIT and
    /// planting refuses the plant even when the source stamp is
    /// unchanged, so the next delete revalidates strictly. No
    /// tolerated flush delta: the settled sample already includes
    /// the commit's own flush, so no bound needs guessing. Any
    /// counter failure plants nothing.
    pub(crate) fn plant_scoped_certificate(
        &self,
        session_id: &str,
        source_stamp: String,
        expected_counters: Option<super::model::CertCounters>,
    ) {
        let Some(expected) = expected_counters else {
            return;
        };
        if self.cert_counters() != Some(expected) {
            return;
        }
        let cert = super::model::ScopedDeleteCertificate {
            source_stamp,
            counters: expected,
        };
        let Ok(mut certs) = self.scoped_certs.lock() else {
            return;
        };
        const MAX_CERTIFICATES: usize = 64;
        if !certs.contains_key(session_id) && certs.len() >= MAX_CERTIFICATES {
            if let Some(evict) = certs.keys().next().cloned() {
                certs.remove(&evict);
            }
        }
        certs.insert(session_id.to_string(), cert);
    }

    /// Certificate validity plus the exact counter sample the decision
    /// was made from. Callers bind this sample as their proof token:
    /// it is the state the decision validated, captured atomically
    /// with the comparison (never a later resample, which could
    /// absorb a write landing after the decision). `total_changes`
    /// covers same-connection writes (direct FTS shadow writes
    /// included) that no row comparison can see; `data_version`
    /// covers external commits; `schema_version` covers DDL. Any
    /// movement is a conservative strict-validation miss, not proof
    /// of corruption and never a reason to scan or rebuild FTS.
    pub(crate) fn scoped_certificate_decision(
        &self,
        session_id: &str,
        current_source_stamp: &str,
    ) -> (CertStatus, Option<super::model::CertCounters>) {
        // The token is sampled even with no certificate planted: it
        // bounds the splice commit transaction either way, so a
        // write landing between validation and that transaction is
        // revalidated there instead of certified.
        let counters = self.cert_counters();
        let cert = match self.scoped_certs.lock() {
            Ok(certs) => match certs.get(session_id) {
                Some(cert) => cert.clone(),
                None => return (CertStatus::Absent, counters),
            },
            Err(_) => return (CertStatus::Invalid, counters),
        };
        let status = if counters == Some(cert.counters) && cert.source_stamp == current_source_stamp
        {
            CertStatus::Valid
        } else {
            CertStatus::Invalid
        };
        (status, counters)
    }

    /// Whether this connection has fenced the session (an unresolved
    /// scoped-delete replay) — targeted recovery bookkeeping only.
    pub(crate) fn session_is_fenced(&self, session_id: &str) -> bool {
        self.fenced_sessions
            .lock()
            .map(|fenced| fenced.contains(session_id))
            .unwrap_or(false)
    }

    /// Whether this connection may still owe intent replay/clear for
    /// the session (tracked at startup discovery or by an operation
    /// of this connection).
    pub(crate) fn session_has_pending_intent(&self, session_id: &str) -> bool {
        self.pending_intents
            .lock()
            .map(|pending| pending.contains_key(session_id))
            .unwrap_or(false)
    }

    pub(crate) fn fence_session(&self, session_id: &str) {
        if let Ok(mut fenced) = self.fenced_sessions.lock() {
            fenced.insert(session_id.to_string());
        }
    }

    pub(crate) fn clear_session_fence(&self, session_id: &str) {
        if let Ok(mut fenced) = self.fenced_sessions.lock() {
            fenced.remove(session_id);
        }
    }

    /// Record that this connection may owe intent replay/clear for a
    /// session. When the operation's payload is known, its transient
    /// loaded form rides along as pending evidence (one source of
    /// truth with the durable intent); a payload-less mark never
    /// downgrades existing evidence.
    pub(crate) fn mark_pending_intent(
        &self,
        session_id: &str,
        evidence: Option<&crate::transcripts::scoped_intent::Payload>,
    ) {
        match evidence {
            Some(payload) => {
                let _ = self.mark_pending_intent_evidence(session_id, payload);
            }
            None => {
                if let Ok(mut pending) = self.pending_intents.lock() {
                    pending.entry(session_id.to_string()).or_insert(None);
                }
            }
        }
    }

    /// Install `evidence` as this session's pending evidence and
    /// report exactly what this call changed, so a pre-publication
    /// abort can undo only its own install (see
    /// `undo_pending_intent_mark`). An older payload-less tracked
    /// mark is reported as `EmptySlot` — never silently dropped;
    /// evidence already present is `NotOwned` and untouched.
    pub(crate) fn mark_pending_intent_evidence(
        &self,
        session_id: &str,
        evidence: &crate::transcripts::scoped_intent::Payload,
    ) -> PendingMarkOwnership {
        use std::collections::hash_map::Entry;
        let loaded = evidence.clone().into_loaded(session_id);
        let Ok(mut pending) = self.pending_intents.lock() else {
            return PendingMarkOwnership::NotOwned;
        };
        match pending.entry(session_id.to_string()) {
            Entry::Vacant(slot) => {
                slot.insert(Some(loaded.clone()));
                PendingMarkOwnership::NewEntry(loaded)
            }
            Entry::Occupied(mut slot) => {
                if slot.get().is_none() {
                    *slot.get_mut() = Some(loaded.clone());
                    PendingMarkOwnership::EmptySlot(loaded)
                } else {
                    PendingMarkOwnership::NotOwned
                }
            }
        }
    }

    /// Undo one `mark_pending_intent_evidence` install, only while
    /// the pending entry still holds exactly that install's
    /// evidence: a `NewEntry` is removed; an `EmptySlot` is restored
    /// to the older payload-less tracked mark (not deleted); a
    /// `NotOwned`/foreign entry is never touched. Used only where
    /// the attempt provably published nothing (splice `Stale`
    /// before any intent write or rename) — never after a possible
    /// swap, where the fence/replay path owns the mark.
    pub(crate) fn undo_pending_intent_mark(
        &self,
        session_id: &str,
        ownership: &PendingMarkOwnership,
    ) {
        let (loaded, was_empty_slot) = match ownership {
            PendingMarkOwnership::NewEntry(loaded) => (loaded, false),
            PendingMarkOwnership::EmptySlot(loaded) => (loaded, true),
            PendingMarkOwnership::NotOwned => return,
        };
        let Ok(mut pending) = self.pending_intents.lock() else {
            return;
        };
        if pending.get(session_id) == Some(&Some(loaded.clone())) {
            if was_empty_slot {
                if let Some(slot) = pending.get_mut(session_id) {
                    *slot = None;
                }
            } else {
                pending.remove(session_id);
            }
        }
    }

    /// The pending evidence for one session, when this connection
    /// recorded the operation's payload and it has not resolved yet.
    pub(crate) fn pending_intent_evidence(
        &self,
        session_id: &str,
    ) -> Option<crate::transcripts::scoped_intent::Loaded> {
        self.pending_intents
            .lock()
            .ok()
            .and_then(|pending| pending.get(session_id).cloned().flatten())
    }

    pub(crate) fn clear_pending_intent(&self, session_id: &str) {
        if let Ok(mut pending) = self.pending_intents.lock() {
            pending.remove(session_id);
        }
    }

    pub(crate) fn fenced_session_ids(&self) -> Vec<String> {
        self.fenced_sessions
            .lock()
            .map(|fenced| fenced.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub(crate) fn pending_intent_ids(&self) -> Vec<String> {
        self.pending_intents
            .lock()
            .map(|pending| pending.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// App data directory hosting the DB and the transcript file store.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    // ---- kv --------------------------------------------------------------

    pub fn kv_get(&self, ns: &str, key: &str) -> Result<Option<Value>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT value_json FROM kv WHERE ns = ?1 AND key = ?2")?;
        let mut rows = stmt.query(params![ns, key])?;
        if let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            Ok(Some(serde_json::from_str(&raw)?))
        } else {
            Ok(None)
        }
    }

    pub fn kv_set(&self, ns: &str, key: &str, value: &Value) -> Result<()> {
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO kv (ns, key, value_json, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(ns, key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at",
        )?;
        stmt.execute(params![ns, key, value.to_string(), now_ms()])?;
        Ok(())
    }

    pub fn kv_delete(&self, ns: &str, key: &str) -> Result<()> {
        let mut stmt = self
            .conn
            .prepare_cached("DELETE FROM kv WHERE ns = ?1 AND key = ?2")?;
        stmt.execute(params![ns, key])?;
        Ok(())
    }

    // ---- settings compatibility shims (kv ns='app') -----------------------

    pub fn get_setting(&self, key: &str) -> Result<Option<Value>> {
        let mut value = self.kv_get("app", key)?;
        if key == "app" {
            if let Some(value) = value.as_mut() {
                strip_obsolete_plan_approval_permission_mode(value);
            }
        }
        Ok(value)
    }

    pub fn set_setting(&self, key: &str, value: &Value) -> Result<()> {
        if key != "app" {
            return self.kv_set("app", key, value);
        }
        let mut sanitized = value.clone();
        strip_obsolete_plan_approval_permission_mode(&mut sanitized);
        self.kv_set("app", key, &sanitized)
    }

    // ---- projects ----------------------------------------------------------

    /// Upsert a project row by path, returning its id. A path the database has
    /// not seen yet is stored with the current time as both its creation and its
    /// ordering position; an existing row keeps its ordering position unless
    /// `touch` is set. Workspace activation registers with `touch = false`, so
    /// reopening a project never moves it in the lists ordered by
    /// `last_opened_at`. The path is canonicalized when it exists on disk
    /// (matching `WorkspaceState::set`) so symlinked spellings of the same
    /// directory share one row.
    pub fn ensure_project(&self, path: &str, touch: bool) -> Result<i64> {
        if path.starts_with(super::REMOTE_PROJECT_PREFIX) {
            self.remote_workspace_for_path(path)?;
            let id = self.conn.query_row(
                "SELECT id FROM projects WHERE path = ?1",
                params![path],
                |row| row.get::<_, i64>(0),
            )?;
            if touch {
                self.conn.execute(
                    "UPDATE projects SET last_opened_at = ?1 WHERE id = ?2",
                    params![now_ms(), id],
                )?;
            }
            return Ok(id);
        }
        upsert_project_row(&self.conn, path, touch)?
            .ok_or_else(|| anyhow!("project path must not be blank"))
    }

    pub fn project_path(&self, id: i64) -> Result<Option<String>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path FROM projects WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        Ok(rows.next()?.map(|r| r.get(0)).transpose()?)
    }

    pub fn get_project(&self, id: i64) -> Result<Option<ProjectRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, path, name, pinned, created_at, last_opened_at
         FROM projects
         WHERE id = ?1",
        )?;
        stmt.query_row(params![id], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                pinned: row.get(3)?,
                created_at: row.get(4)?,
                last_opened_at: row.get(5)?,
            })
        })
        .optional()
        .map_err(Into::into)
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, path, name, pinned, created_at, last_opened_at
         FROM projects
         ORDER BY pinned DESC, last_opened_at DESC, name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                pinned: row.get(3)?,
                created_at: row.get(4)?,
                last_opened_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Session ids attached to a project row, including sessions already
    /// marked deleted. Callers delete each session so its transcript files follow.
    pub fn project_session_ids(&self, path: &str) -> Result<Vec<String>> {
        let path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT s.id FROM sessions s
             JOIN projects p ON p.id = s.project_id
             WHERE p.path = ?1",
        )?;
        let rows = stmt.query_map(params![path], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Delete a project row by canonical path. Returns whether a row existed so
    /// callers can report an idempotent removal.
    pub fn delete_project(&self, path: &str) -> Result<bool> {
        let path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let deleted = self
            .conn
            .prepare_cached("DELETE FROM projects WHERE path = ?1")?
            .execute(params![path])?;
        Ok(deleted > 0)
    }

    pub fn get_project_memory(&self, path: &str) -> Result<ProjectMemoryRecord> {
        let key = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let value = self.kv_get(PROJECT_MEMORY_NAMESPACE, &key)?;
        let content = value
            .as_ref()
            .and_then(|item| item.get("content"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let updated_at = value
            .as_ref()
            .and_then(|item| item.get("updatedAt"))
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let entries = value.as_ref().and_then(parse_project_memory_entries);
        Ok(ProjectMemoryRecord {
            content,
            entries,
            updated_at,
        })
    }

    /// Drop the durable memory entry for a project path. A missing entry is
    /// ignored so removing a project stays idempotent.
    pub fn delete_project_memory(&self, path: &str) -> Result<()> {
        let path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        self.kv_delete(PROJECT_MEMORY_NAMESPACE, &path)
    }

    pub fn set_project_memory(&self, path: &str, content: &str) -> Result<ProjectMemoryRecord> {
        let project_path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        if content.len() > MAX_PROJECT_MEMORY_BYTES {
            return Err(anyhow!(
                "project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"
            ));
        }
        self.ensure_project(&project_path, false)?;
        let updated_at = now_ms();
        self.kv_set(
            PROJECT_MEMORY_NAMESPACE,
            &project_path,
            &serde_json::json!({ "content": content, "updatedAt": updated_at }),
        )?;
        Ok(ProjectMemoryRecord {
            content: content.to_string(),
            entries: None,
            updated_at,
        })
    }

    pub fn set_project_memory_entries(
        &self,
        path: &str,
        raw_entries: &Value,
    ) -> Result<ProjectMemoryRecord> {
        let project_path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let entries = normalize_project_memory_entries(raw_entries)?;
        let content = render_project_memory_entries(&entries);
        if content.len() > MAX_PROJECT_MEMORY_BYTES {
            return Err(anyhow!(
                "project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"
            ));
        }
        self.ensure_project(&project_path, false)?;
        let updated_at = now_ms();
        self.kv_set(
            PROJECT_MEMORY_NAMESPACE,
            &project_path,
            &serde_json::json!({
                "format": "entries-v1",
                "content": content,
                "entries": entries,
                "updatedAt": updated_at
            }),
        )?;
        Ok(ProjectMemoryRecord {
            content,
            entries: Some(entries),
            updated_at,
        })
    }
}

pub(crate) fn parse_project_memory_entries(value: &Value) -> Option<Vec<ProjectMemoryEntryRecord>> {
    let entries = value.get("entries")?.as_array()?;
    entries
        .iter()
        .map(|entry| {
            Some(ProjectMemoryEntryRecord {
                id: entry.get("id")?.as_str()?.to_string(),
                title: entry.get("title")?.as_str()?.to_string(),
                content: entry.get("content")?.as_str()?.to_string(),
            })
        })
        .collect()
}

pub(crate) fn normalize_project_memory_entries(
    value: &Value,
) -> Result<Vec<ProjectMemoryEntryRecord>> {
    let entries = value
        .as_array()
        .ok_or_else(|| anyhow!("project memory entries must be an array"))?;
    let mut normalized = Vec::with_capacity(entries.len());
    for entry in entries {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow!("project memory entry id required"))?;
        let title = entry
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let content = entry
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if content.is_empty() {
            continue;
        }
        normalized.push(ProjectMemoryEntryRecord {
            id: id.to_string(),
            title: title.to_string(),
            content: content.to_string(),
        });
    }
    Ok(normalized)
}

pub(crate) fn render_project_memory_entries(entries: &[ProjectMemoryEntryRecord]) -> String {
    entries
        .iter()
        .map(|entry| {
            if entry.title.is_empty() {
                entry.content.clone()
            } else {
                format!("## {}\n\n{}", entry.title, entry.content)
            }
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}
