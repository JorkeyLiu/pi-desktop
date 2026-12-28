use super::*;
use crate::transcripts::{append_message, transcript_path};
use serde_json::json;
use tempfile::tempdir;

include!("transcripts_snapshots_tests/overlay.rs");
include!("transcripts_snapshots_tests/rewrite.rs");
include!("transcripts_snapshots_tests/fold.rs");
include!("transcripts_snapshots_tests/lock.rs");
include!("transcripts_snapshots_tests/compaction.rs");
include!("transcripts_snapshots_tests/prune.rs");
include!("transcripts_snapshots_tests/tail.rs");
include!("transcripts_snapshots_tests/cache.rs");
include!("transcripts_snapshots_tests/maintenance.rs");
