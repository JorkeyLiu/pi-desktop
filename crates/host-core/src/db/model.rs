use super::*;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub pinned: bool,
    pub created_at: i64,
    pub last_opened_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemoryRecord {
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<ProjectMemoryEntryRecord>>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemoryEntryRecord {
    pub id: String,
    pub title: String,
    pub content: String,
}

pub struct Database {
    pub(crate) conn: Connection,
    /// App data directory (the sqlite file's parent); transcript files live
    /// under `<data_dir>/sessions/` (D119).
    pub(crate) data_dir: std::path::PathBuf,
    /// Connection-local scoped-delete validation certificates, bounded.
    /// Never persisted: absent after restart, re-established only by a
    /// strict successful validation plus a committed known-local delete.
    pub(crate) scoped_certs:
        std::sync::Mutex<std::collections::HashMap<String, ScopedDeleteCertificate>>,
    /// Sessions whose post-rename scoped delete did not commit durably;
    /// direct entrypoints retry recovery before serving them.
    pub(crate) fenced_sessions: std::sync::Mutex<std::collections::HashSet<String>>,
    /// Sessions with a scoped-delete intent this connection may still owe
    /// replay/clear for (in-process mirror of the on-disk intent files).
    /// The value is the operation's transient intent evidence when the
    /// payload is known on this connection (same metadata/digests/roots
    /// as the durable intent, one source of truth), so a missing intent
    /// file can still replay exactly; `None` is knowledge without
    /// payload. Held only until the operation resolves.
    pub(crate) pending_intents: std::sync::Mutex<
        std::collections::HashMap<String, Option<crate::transcripts::scoped_intent::Loaded>>,
    >,
}

/// A small connection-local certificate that one session's stored index
/// columns were strictly validated against its transcript at a known
/// committed point. Carries the full source stamp plus constant
/// counters only — no ordered id vector and no per-message shadow
/// state. Validity is component equality against a live counter
/// sample, never a digest claimed to prove FTS integrity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CertStatus {
    Valid,
    Invalid,
    Absent,
}

/// The constant counter sample a certificate decision is bound to:
/// (`total_changes()`, `PRAGMA data_version`, `PRAGMA schema_version`).
/// `total_changes` moves on any same-connection write (direct FTS
/// shadow writes included); `data_version` moves on any external
/// commit; `schema_version` moves on same-connection DDL. Movement
/// is a conservative miss (strict validation), never proof of
/// corruption.
pub(crate) type CertCounters = (i64, i64, i64);

#[derive(Debug, Clone)]
pub(crate) struct ScopedDeleteCertificate {
    /// Canonical encoding of the full transcript source stamp
    /// (owner + pack generations + snapshot sidecar) at plant time.
    pub(crate) source_stamp: String,
    /// Counter sample at plant time; see [`CertCounters`].
    pub(crate) counters: CertCounters,
}

pub(crate) struct PlanWorkRow {
    pub(crate) proposal_id: String,
    pub(crate) session_id: String,
    pub(crate) turn_id: String,
    pub(crate) tool_call_id: String,
    pub(crate) execution_id: Option<String>,
    pub(crate) status: String,
    pub(crate) execution_state: Option<String>,
}
