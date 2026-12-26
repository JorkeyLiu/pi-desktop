//! Snapshot-line appending, including torn-tail fencing at the boundary.

use std::{
    fs::{self, OpenOptions},
    path::Path,
};

use anyhow::{Context, Result};

/// Suffix fenced onto an unterminated tail line at the snapshot append
/// boundary (see [`append_snapshot_line`]). Leading space keeps it visually
/// separate; the trailing bytes make the physical line unparseable, which
/// is the fence's whole job — no new format, the line stays one physical
/// line and is copied verbatim by every later rewrite/fold.
pub(super) const TORN_TAIL_FENCE: &str = " #torn-tail-fenced";

/// Append one snapshot line; caller holds the shared write lock and has
/// just refreshed the cache, so `complete_len` is the offset just past the
/// last complete line and `fence_tail` is that scan's classification of
/// any bytes past it (see `SnapshotCache::torn_tail_accepted`). The append
/// itself never re-reads the tail: whatever its size, the decision was
/// already made from the line the scan buffered to find the tail.
///
/// The shared [`super::super::append_line`] terminates an unterminated tail with
/// a bare newline before the new line. For the main transcript that is
/// right; for the sidecar it would promote a tail that fully parses as
/// this session's schema-1 line into an accepted overlay — resurrecting,
/// possibly, a key a mandatory `forget` already removed from the complete
/// lines. So a classified tail instead gets the fence suffix: its raw
/// bytes stay verbatim as the prefix of the same physical line, the
/// suffix makes that line unparseable, and the new record still starts
/// on its own line. Every other tail (foreign, newer schema, malformed,
/// invalid UTF-8) keeps the plain termination — unaccepted either way.
///
/// Recovery tradeoff, stated plainly: the suffix is added bytes on a line
/// no build will ever overlay again. That is safe here only because an
/// unterminated tail is by construction a write that never completed —
/// its `sync_data` never returned success, so no caller was ever told
/// that snapshot was durable, and the transcript (the authority for
/// confirmed content) never contained it. The alternative terminations
/// are worse: a bare newline silently promotes unconfirmed content to
/// newest-overlay status, and truncating the tail destroys its bytes.
/// Confirmed-complete lines are never fenced, truncated, or altered.
pub(super) fn append_snapshot_line(
    path: &Path,
    fence_tail: bool,
    complete_len: u64,
    line: String,
) -> Result<()> {
    use std::io::Write as _;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    // Open first, then stat the opened file: a missing sidecar is created
    // by the open (length 0, the normal first-append path below), and any
    // real metadata failure propagates instead of being masked as an
    // empty file. The length only decides whether a torn tail precedes
    // this record; `complete_len` came from the cache scan under the lock.
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    let len = file.metadata()?.len();
    if len > complete_len {
        // Torn-tail path (rare): fence or plain termination, then the new
        // record — assembled and written in one write.
        let mut buf = String::with_capacity(TORN_TAIL_FENCE.len() + line.len() + 2);
        if fence_tail {
            buf.push_str(TORN_TAIL_FENCE);
        }
        buf.push('\n');
        buf.push_str(&line);
        buf.push('\n');
        file.write_all(buf.as_bytes())?;
    } else {
        // Normal path: no extra copy — the line's own buffer gains its
        // newline and goes out in the same single write.
        let mut line = line;
        line.push('\n');
        file.write_all(line.as_bytes())?;
    }
    file.flush()?;
    file.sync_data()
        .with_context(|| format!("flush {}", path.display()))
}
