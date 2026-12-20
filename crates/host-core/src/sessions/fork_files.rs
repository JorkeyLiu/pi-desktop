//! Preserve session-owned inputs without inheriting arbitrary scratch outputs.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde_json::Value;

use crate::scratch;
use crate::transcripts::{CompactionRecord, MessageRecord};

/// Roll back copied inputs if transcript/index publication fails.
pub(super) struct ForkFiles {
    destination: PathBuf,
    committed: bool,
}

impl ForkFiles {
    pub(super) fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for ForkFiles {
    fn drop(&mut self) {
        if !self.committed && self.destination.exists() {
            if let Err(error) = fs::remove_dir_all(&self.destination) {
                tracing::warn!(%error, "fork attachment rollback failed");
            }
        }
    }
}

// A file name must not match a prefix of another file name. Inline references
// may be quoted, Markdown links, or plain paths in model/context text.
fn reference_end(tail: &str) -> bool {
    tail.chars().next().is_none_or(|c| {
        c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ')' | ']' | '}' | ',' | ';')
    })
}

fn reference_start(prefix: &str) -> bool {
    prefix.chars().next_back().is_none_or(|c| {
        c.is_whitespace() || matches!(c, '@' | '"' | '\'' | '`' | '(' | '[' | '{' | '=' | ':')
    })
}

/// One pasted path spelling that must become the child's path. Replacements
/// are stored in the order the old per-file scan applied them (source path,
/// canonical path, Windows spelling for each directory entry), so a filename
/// that prefixes another filename keeps the same winner.
#[derive(Clone)]
struct Replacement {
    source: String,
    target: String,
    input: usize,
}

struct ReplacementTrie {
    /// Cheap first-byte filter: most transcript bytes cannot start a path.
    starts: [bool; 256],
    children: HashMap<u8, ReplacementTrie>,
    /// Replacement indices ending at this node, in application order.
    matches: Vec<usize>,
}

impl Default for ReplacementTrie {
    fn default() -> Self {
        Self {
            starts: [false; 256],
            children: HashMap::new(),
            matches: Vec::new(),
        }
    }
}

impl ReplacementTrie {
    fn insert(&mut self, source: &str, replacement: usize) {
        let bytes = source.as_bytes();
        self.starts[bytes[0] as usize] = true;
        let mut node = self;
        for byte in bytes {
            node = node.children.entry(*byte).or_default();
        }
        node.matches.push(replacement);
    }
}

/// Replace every known pasted reference in one pass. Every target lives under
/// the child session id, so no replacement can produce a source of another
/// replacement; the old sequence of whole-transcript scans and this single
/// trie walk therefore produce the same text and the same per-file flags.
fn replace_references(
    text: &mut String,
    trie: &ReplacementTrie,
    replacements: &[Replacement],
    referenced: &mut [bool],
) -> bool {
    let bytes = text.as_bytes();
    let mut result = String::new();
    let mut copied = 0;
    let mut position = 0;
    let mut changed = false;
    while position < bytes.len() {
        if !trie.starts[bytes[position] as usize] {
            position += if bytes[position].is_ascii() {
                1
            } else {
                text[position..].chars().next().unwrap().len_utf8()
            };
            continue;
        }
        let Some(mut node) = trie.children.get(&bytes[position]) else {
            position += 1;
            continue;
        };
        let starts_reference = reference_start(&text[..position]);
        let mut best: Option<(usize, usize)> = None;
        let mut cursor = position + 1;
        while cursor < bytes.len() {
            let Some(next) = node.children.get(&bytes[cursor]) else {
                break;
            };
            node = next;
            cursor += 1;
            for &index in &node.matches {
                if best.is_some_and(|(current, _)| current <= index) {
                    continue;
                }
                if starts_reference && reference_end(&text[cursor..]) {
                    best = Some((index, cursor));
                    break;
                }
            }
        }
        if let Some((index, end)) = best {
            let replacement = &replacements[index];
            if result.is_empty() {
                result.reserve(text.len());
            }
            result.push_str(&text[copied..position]);
            result.push_str(&replacement.target);
            copied = end;
            position = end;
            referenced[replacement.input] = true;
            changed = true;
        } else {
            position += if bytes[position].is_ascii() {
                1
            } else {
                text[position..].chars().next().unwrap().len_utf8()
            };
        }
    }
    if changed {
        result.push_str(&text[copied..]);
        *text = result;
    }
    changed
}

fn rewrite_value(
    value: &mut Value,
    trie: &ReplacementTrie,
    replacements: &[Replacement],
    referenced: &mut [bool],
) {
    match value {
        Value::String(text) => {
            replace_references(text, trie, replacements, referenced);
        }
        Value::Array(values) => {
            for value in values {
                rewrite_value(value, trie, replacements, referenced);
            }
        }
        Value::Object(values) => {
            for value in values.values_mut() {
                rewrite_value(value, trie, replacements, referenced);
            }
        }
        _ => {}
    }
}

fn rewrite_transcript(
    records: &mut [MessageRecord],
    compactions: &mut [CompactionRecord],
    trie: &ReplacementTrie,
    replacements: &[Replacement],
    referenced: &mut [bool],
) {
    for record in records {
        rewrite_value(&mut record.blocks, trie, replacements, referenced);
        if let Some(meta) = &mut record.meta {
            rewrite_value(meta, trie, replacements, referenced);
        }
    }
    for record in compactions {
        replace_references(&mut record.summary, trie, replacements, referenced);
        for value in [&mut record.retained_tail, &mut record.details]
            .into_iter()
            .flatten()
        {
            rewrite_value(value, trie, replacements, referenced);
        }
    }
}

struct PastedInput {
    path: PathBuf,
    target: PathBuf,
    is_file: bool,
}

pub(super) fn preserve(
    data_dir: &Path,
    source_id: &str,
    child_id: &str,
    records: &mut [MessageRecord],
    compactions: &mut [CompactionRecord],
) -> Result<ForkFiles> {
    let source = scratch::session_dir(data_dir, source_id)
        .ok_or_else(|| anyhow!("invalid source session id"))?;
    let destination = scratch::session_dir(data_dir, child_id)
        .ok_or_else(|| anyhow!("invalid child session id"))?;
    if destination.try_exists()? {
        return Err(anyhow!("fork scratch directory already exists"));
    }
    let guard = ForkFiles {
        destination,
        committed: false,
    };
    let pasted = source.join("pasted");
    // Scratch is disposable: historical inputs that have already expired do
    // not prevent branching. Never follow a link out of the owned input tree.
    for directory in [scratch::base_dir(data_dir), source, pasted.clone()] {
        match fs::symlink_metadata(&directory) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => return Err(anyhow!("fork input directory is not a regular directory")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(guard),
            Err(error) => return Err(error.into()),
        }
    }
    // Collect every spelling once, then walk the transcript a single time.
    // The replacement table keeps the old order (source, canonical, Windows)
    // for each entry so overlapping file names resolve identically.
    let mut inputs: Vec<PastedInput> = Vec::new();
    let mut replacements: Vec<Replacement> = Vec::new();
    for entry in fs::read_dir(&pasted)? {
        let entry = entry?;
        let path = entry.path();
        let target = guard.destination.join("pasted").join(entry.file_name());
        let is_file = entry.file_type()?.is_file();
        let source_path = path.to_string_lossy().into_owned();
        let target_path = target.to_string_lossy().into_owned();
        let input = inputs.len();
        replacements.push(Replacement {
            source: source_path.clone(),
            target: target_path.clone(),
            input,
        });
        if is_file {
            let canonical = path.canonicalize()?;
            let canonical_path = canonical.to_string_lossy();
            if canonical_path != source_path {
                replacements.push(Replacement {
                    source: canonical_path.into_owned(),
                    target: target_path.clone(),
                    input,
                });
            }
        }
        // Renderer path references may use forward slashes on Windows.
        #[cfg(windows)]
        {
            replacements.push(Replacement {
                source: source_path.replace('\\', "/"),
                target: target_path.replace('\\', "/"),
                input,
            });
        }
        inputs.push(PastedInput {
            path,
            target,
            is_file,
        });
    }
    let mut trie = ReplacementTrie::default();
    for (index, replacement) in replacements.iter().enumerate() {
        trie.insert(&replacement.source, index);
    }
    let mut referenced = vec![false; inputs.len()];
    rewrite_transcript(records, compactions, &trie, &replacements, &mut referenced);
    for (index, input) in inputs.iter().enumerate() {
        if !referenced[index] {
            continue;
        }
        if !input.is_file {
            return Err(anyhow!("referenced fork input is not a regular file"));
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(
                windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
            );
        }
        let mut source_file = options.open(&input.path).context("open fork input")?;
        let metadata = source_file.metadata()?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(anyhow!("referenced fork input is not a regular file"));
        }
        fs::create_dir_all(guard.destination.join("pasted"))?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&input.target)
            .context("create fork input copy")?;
        std::io::copy(&mut source_file, &mut output).context("copy fork input")?;
        output.sync_all()?;
    }
    Ok(guard)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Measurement fixture for the pasted-input scan: one direct `preserve`
    /// call over a 4,000-record transcript with P referenced pasted files.
    /// Run explicitly with `--ignored --nocapture`; it reports wall-clock time
    /// only and is not an assertion fixture.
    #[test]
    #[ignore = "measurement fixture: run explicitly with --ignored --nocapture"]
    fn pasted_scan_performance_fixture_reports_work() {
        const ROWS: usize = 4_000;
        const ROW_TEXT: usize = 2_048;
        let body = "x".repeat(ROW_TEXT);
        let dir = tempfile::tempdir().unwrap();
        for pasted_count in [1, 4, 16] {
            let source_id = format!("source-{pasted_count}");
            let pasted = dir.path().join("scratch").join(&source_id).join("pasted");
            fs::create_dir_all(&pasted).unwrap();
            let files: Vec<PathBuf> = (0..pasted_count)
                .map(|index| {
                    let path = pasted.join(format!("paste-{index:02}.txt"));
                    fs::write(&path, format!("bytes {index}")).unwrap();
                    path
                })
                .collect();
            let mut records: Vec<MessageRecord> = (0..ROWS)
                .map(|index| {
                    let mut blocks = json!([{
                        "type": "text",
                        "text": format!("row {index} {body}")
                    }]);
                    if let Some(file) = files.get(index) {
                        blocks.as_array_mut().unwrap().push(json!({
                            "type": "attachment",
                            "ref": format!("@\"{}\"", file.display())
                        }));
                    }
                    message(blocks)
                })
                .collect();
            let child_id = format!("child-{pasted_count}");
            let started = std::time::Instant::now();
            let guard = preserve(dir.path(), &source_id, &child_id, &mut records, &mut []).unwrap();
            let elapsed = started.elapsed();
            guard.commit();
            println!(
                "pasted scan: pasted_count={pasted_count} rows={ROWS} elapsed={:.2} ms",
                elapsed.as_secs_f64() * 1_000.0
            );
        }
    }

    fn message(blocks: Value) -> MessageRecord {
        MessageRecord {
            id: "message".into(),
            role: "user".into(),
            tool_name: None,
            is_error: false,
            blocks,
            meta: None,
            created_at: "2026-09-21T00:00:00Z".into(),
            announce_order: None,
            context_anchor: None,
        }
    }

    #[test]
    fn copies_structured_and_compacted_inputs_and_rolls_back_until_committed() {
        let dir = tempfile::tempdir().unwrap();
        let pasted = dir.path().join("scratch").join("source").join("pasted");
        fs::create_dir_all(&pasted).unwrap();
        let file = pasted.join("input.txt");
        fs::write(&file, "bytes").unwrap();
        let canonical = file.canonicalize().unwrap();
        let mut records = vec![message(json!([{"type":"attachment", "ref": file}]))];
        let mut compactions: Vec<CompactionRecord> = vec![serde_json::from_value(json!({
            "id":"checkpoint", "summary":format!("Read @\"{}\"", canonical.display()),
            "throughMessageId":"message", "tokensBefore":10, "createdAt":"now",
            "retainedTail":[{"blocks":[{"ref": file}]}], "details":{"file": file}
        }))
        .unwrap()];
        let guard = preserve(
            dir.path(),
            "source",
            "child",
            &mut records,
            &mut compactions,
        )
        .unwrap();
        let target = dir
            .path()
            .join("scratch")
            .join("child")
            .join("pasted")
            .join("input.txt");
        assert_eq!(fs::read_to_string(&target).unwrap(), "bytes");
        assert_eq!(
            records[0].blocks[0]["ref"],
            target.to_string_lossy().as_ref()
        );
        assert_eq!(
            compactions[0].summary,
            format!("Read @\"{}\"", target.display())
        );
        assert_eq!(
            compactions[0].retained_tail.as_ref().unwrap()[0]["blocks"][0]["ref"],
            target.to_string_lossy().as_ref()
        );
        assert_eq!(
            compactions[0].details.as_ref().unwrap()["file"],
            target.to_string_lossy().as_ref()
        );
        drop(guard);
        assert!(!dir.path().join("scratch/child").exists());
        assert_eq!(fs::read_to_string(file).unwrap(), "bytes");
    }

    #[test]
    fn expired_inputs_do_not_prevent_forking() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("scratch/source/pasted/missing.txt");
        let mut records = vec![message(json!([{"ref":missing}]))];
        preserve(dir.path(), "source", "child", &mut records, &mut [])
            .unwrap()
            .commit();
        assert_eq!(
            records[0].blocks[0]["ref"],
            missing.to_string_lossy().as_ref()
        );
        assert!(!dir.path().join("scratch/child").exists());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_referenced_symlinks_and_symlinked_input_directories() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let pasted = dir.path().join("scratch/source/pasted");
        fs::create_dir_all(&pasted).unwrap();
        let external = dir.path().join("private.txt");
        fs::write(&external, "private").unwrap();
        let link = pasted.join("link.txt");
        symlink(&external, &link).unwrap();
        let mut records = vec![message(json!([{"ref":link}]))];
        assert!(preserve(dir.path(), "source", "child", &mut records, &mut []).is_err());
        assert!(!dir.path().join("scratch/child").exists());
        fs::remove_file(link).unwrap();
        fs::remove_dir(&pasted).unwrap();
        symlink(dir.path(), &pasted).unwrap();
        assert!(preserve(dir.path(), "source", "child", &mut [], &mut []).is_err());
    }

    /// Two pasted names where one prefixes the other must resolve in the
    /// original per-entry order, not by longest match.
    #[test]
    fn replacement_priority_matches_the_old_entry_order() {
        let rewrite = |pairs: [(&str, &str); 2]| {
            let replacements = pairs
                .map(|(source, target)| Replacement {
                    source: source.into(),
                    target: target.into(),
                    input: 0,
                })
                .to_vec();
            let mut trie = ReplacementTrie::default();
            for (index, replacement) in replacements.iter().enumerate() {
                trie.insert(&replacement.source, index);
            }
            let mut value = Value::String("/scratch/source/pasted/a,b".into());
            let mut referenced = [false; 2];
            rewrite_value(&mut value, &trie, &replacements, &mut referenced);
            value.as_str().unwrap().to_owned()
        };
        let long_first = rewrite([
            ("/scratch/source/pasted/a,b", "/child/long"),
            ("/scratch/source/pasted/a", "/child/short"),
        ]);
        let short_first = rewrite([
            ("/scratch/source/pasted/a", "/child/short"),
            ("/scratch/source/pasted/a,b", "/child/long"),
        ]);
        assert_eq!(long_first, "/child/long");
        assert_eq!(short_first, "/child/short,b");
    }

    #[test]
    fn rewrites_nested_paths_without_matching_file_name_prefixes() {
        let mut value = json!({"blocks": [
            {"path": "/scratch/source/pasted/note.txt"},
            {"text": "Read @\"/scratch/source/pasted/note.txt\" twice /scratch/source/pasted/note.txt"},
            {"text": "/scratch/source/pasted/note.txt.bak"}
        ]});
        let replacements = [Replacement {
            source: "/scratch/source/pasted/note.txt".into(),
            target: "/child/note.txt".into(),
            input: 0,
        }];
        let mut trie = ReplacementTrie::default();
        trie.insert(&replacements[0].source, 0);
        let mut referenced = [false];
        rewrite_value(&mut value, &trie, &replacements, &mut referenced);
        assert!(referenced[0]);
        assert_eq!(value["blocks"][0]["path"], "/child/note.txt");
        assert_eq!(
            value["blocks"][1]["text"],
            "Read @\"/child/note.txt\" twice /child/note.txt"
        );
        assert_eq!(
            value["blocks"][2]["text"],
            "/scratch/source/pasted/note.txt.bak"
        );
    }
}
