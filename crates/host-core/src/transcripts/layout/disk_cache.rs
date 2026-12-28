//! The on-disk layout cache (format version 7): parsing and validating
//! the serialized offsets/ownership/stamps/pool/tasks, its SHA-256 digest,
//! and the atomic store. Every validation failure is a miss, never an
//! error: the caller falls back to a scan.

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{Mutex, OnceLock},
};

use anyhow::Result;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    super::{sniff_line_kind, swap_into_place, transcript_path},
    coord::CoordWalk,
    identity::file_identity,
    resident::layout_cache_path,
    FileIdentity, TaskCallIndex, TranscriptLayout,
};

pub(super) const LAYOUT_CACHE_MIN_LEN: u64 = 2 * 1024 * 1024;
pub(super) const LAYOUT_CACHE_MAX_LAG: u64 = 4 * 1024 * 1024;
pub(super) const LAYOUT_CACHE_MAGIC: &str = "PI-DESKTOP-TRANSCRIPT-LAYOUT";
pub(super) const LAYOUT_CACHE_VERSION: &str = "7";
/// Ownership token for a message whose `parentToolCallId` is absent.
const TOP_LEVEL_OWNERSHIP: u32 = u32::MAX;

macro_rules! cache_next {
    ($lines:expr) => {
        match $lines.next() {
            Some(line) => line,
            None => return Ok(None),
        }
    };
}

pub(super) fn load_layout_cache(
    data_dir: &Path,
    session_id: &str,
    identity: &FileIdentity,
    current_len: u64,
) -> Result<Option<TranscriptLayout>> {
    if current_len < LAYOUT_CACHE_MIN_LEN {
        return Ok(None);
    }
    let cache_path = layout_cache_path(data_dir, session_id)?;
    let raw = match fs::read_to_string(&cache_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            tracing::warn!(%error, "failed to read transcript layout cache");
            return Ok(None);
        }
    };
    let mut lines = raw.lines();
    let mut tokens = lines.next().unwrap_or_default().split_ascii_whitespace();
    if tokens.next() != Some(LAYOUT_CACHE_MAGIC) || tokens.next() != Some(LAYOUT_CACHE_VERSION) {
        return Ok(None);
    }
    let (Some(platform), Some(volume), Some(file_id)) =
        (tokens.next(), tokens.next(), tokens.next())
    else {
        return Ok(None);
    };
    let Some(cached_identity) = FileIdentity::from_tokens(platform, volume, file_id) else {
        return Ok(None);
    };
    if &cached_identity != identity {
        return Ok(None);
    }
    let Some(file_len) = cache_next!(lines).trim().parse::<u64>().ok() else {
        return Ok(None);
    };
    if file_len < LAYOUT_CACHE_MIN_LEN || file_len > current_len {
        return Ok(None);
    }
    let mut counts = cache_next!(lines).split_ascii_whitespace();
    let (Some(message_count), Some(compaction_count)) = (
        counts.next().and_then(|token| token.parse::<usize>().ok()),
        counts.next().and_then(|token| token.parse::<usize>().ok()),
    ) else {
        return Ok(None);
    };
    let Some(offset_count) = message_count.checked_add(compaction_count) else {
        return Ok(None);
    };
    let Ok(file_len_usize) = usize::try_from(file_len) else {
        return Ok(None);
    };
    // A classified JSONL record needs at least `{"type":"message"}\n`;
    // reject impossible counts before reserving memory from cache input.
    if offset_count > file_len_usize / 19 {
        return Ok(None);
    }
    let mut offsets = Vec::with_capacity(offset_count);
    while offsets.len() < offset_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(offset) = token.parse::<u64>().ok() else {
                return Ok(None);
            };
            offsets.push(offset);
        }
        if offsets.len() > offset_count {
            return Ok(None);
        }
    }
    let mut ownership_head = cache_next!(lines).split_ascii_whitespace();
    if ownership_head.next() != Some("ownership") {
        return Ok(None);
    }
    let Some(declared_ownership) = ownership_head.next().and_then(|n| n.parse::<usize>().ok())
    else {
        return Ok(None);
    };
    if declared_ownership != message_count {
        return Ok(None);
    }
    let mut ownership_tokens = Vec::with_capacity(message_count);
    while ownership_tokens.len() < message_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(ownership) = token.parse::<u32>().ok() else {
                return Ok(None);
            };
            ownership_tokens.push(ownership);
        }
        if ownership_tokens.len() > message_count {
            return Ok(None);
        }
    }
    let mut announce_head = cache_next!(lines).split_ascii_whitespace();
    if announce_head.next() != Some("announce") {
        return Ok(None);
    }
    let Some(declared_announce) = announce_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if declared_announce != message_count {
        return Ok(None);
    }
    let mut message_announce = Vec::with_capacity(message_count);
    while message_announce.len() < message_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(order) = token.parse::<i64>().ok() else {
                return Ok(None);
            };
            message_announce.push(order);
        }
        if message_announce.len() > message_count {
            return Ok(None);
        }
    }
    let mut anchor_head = cache_next!(lines).split_ascii_whitespace();
    if anchor_head.next() != Some("anchor") {
        return Ok(None);
    }
    let Some(declared_anchor) = anchor_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if declared_anchor != message_count {
        return Ok(None);
    }
    let mut message_anchor = Vec::with_capacity(message_count);
    while message_anchor.len() < message_count {
        for token in cache_next!(lines).split_ascii_whitespace() {
            let Some(anchor) = token.parse::<i64>().ok() else {
                return Ok(None);
            };
            message_anchor.push(anchor);
        }
        if message_anchor.len() > message_count {
            return Ok(None);
        }
    }
    let mut pool_head = cache_next!(lines).split_ascii_whitespace();
    if pool_head.next() != Some("pool") {
        return Ok(None);
    }
    let Some(pool_count) = pool_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if pool_count > message_count {
        return Ok(None);
    }
    let mut parent_call_ids = Vec::with_capacity(pool_count);
    for _ in 0..pool_count {
        let Some(bytes) = hex::decode(cache_next!(lines).trim()).ok() else {
            return Ok(None);
        };
        let Some(call_id) = String::from_utf8(bytes).ok() else {
            return Ok(None);
        };
        parent_call_ids.push(call_id);
    }
    let mut tasks_head = cache_next!(lines).split_ascii_whitespace();
    if tasks_head.next() != Some("tasks") {
        return Ok(None);
    }
    let Some(task_count) = tasks_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if task_count > message_count {
        return Ok(None);
    }
    let mut task_calls = Vec::with_capacity(task_count);
    for _ in 0..task_count {
        let Some(value) = serde_json::from_str::<Value>(cache_next!(lines)).ok() else {
            return Ok(None);
        };
        let Some(message_index) = value
            .get("messageIndex")
            .and_then(Value::as_u64)
            .and_then(|index| usize::try_from(index).ok())
        else {
            return Ok(None);
        };
        let Some(call_id) = value.get("callId").and_then(Value::as_str) else {
            return Ok(None);
        };
        if message_index >= message_count || call_id.is_empty() {
            return Ok(None);
        }
        task_calls.push(TaskCallIndex {
            message_index,
            call_id: call_id.to_string(),
            delegation_id: value
                .get("delegationId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            resume: value
                .get("resume")
                .and_then(Value::as_str)
                .map(str::to_owned),
            nested_parent: value
                .get("nestedParent")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    }
    let mut childrefs_head = cache_next!(lines).split_ascii_whitespace();
    if childrefs_head.next() != Some("childrefs") {
        return Ok(None);
    }
    let Some(childref_count) = childrefs_head.next().and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(None);
    };
    if childref_count > message_count {
        return Ok(None);
    }
    let mut message_child: Vec<Option<super::super::child_pack::ChildRefMeta>> =
        vec![None; message_count];
    for _ in 0..childref_count {
        let Some(value) = serde_json::from_str::<Value>(cache_next!(lines)).ok() else {
            return Ok(None);
        };
        let (Some(message_index), Some(gen), Some(off), Some(len), Some(pay)) = (
            value
                .get("messageIndex")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok()),
            value.get("gen").and_then(Value::as_u64),
            value.get("off").and_then(Value::as_u64),
            value.get("len").and_then(Value::as_u64),
            value.get("pay").and_then(Value::as_str),
        ) else {
            return Ok(None);
        };
        if message_index >= message_count || message_child[message_index].is_some() {
            return Ok(None);
        }
        message_child[message_index] = Some(super::super::child_pack::ChildRefMeta {
            gen,
            off,
            len,
            pay: pay.to_string(),
            id: value
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            call_id: value
                .get("callId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            tool_name: value
                .get("toolName")
                .and_then(Value::as_str)
                .map(str::to_owned),
            nested_parent: value
                .get("nestedParent")
                .and_then(Value::as_str)
                .map(str::to_owned),
            hint: value
                .get("childFactsHint")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok()),
        });
    }
    let mut checksum = cache_next!(lines).split_ascii_whitespace();
    if checksum.next() != Some("checksum") {
        return Ok(None);
    }
    let Some(checksum) = checksum.next() else {
        return Ok(None);
    };
    if lines.next().is_some() {
        return Ok(None);
    }
    let mut message_offsets = Vec::with_capacity(message_count);
    let mut compaction_offsets = Vec::with_capacity(compaction_count);
    for (index, offset) in offsets.into_iter().enumerate() {
        if index < message_count {
            message_offsets.push(offset);
        } else {
            compaction_offsets.push(offset);
        }
    }
    let message_parent = ownership_tokens
        .into_iter()
        .map(|token| (token != TOP_LEVEL_OWNERSHIP).then_some(token))
        .collect();
    let mut layout = TranscriptLayout {
        message_offsets,
        compaction_offsets,
        file_len,
        identity: cached_identity,
        message_parent,
        message_announce,
        message_anchor,
        parent_call_ids,
        effective_coords: Vec::new(),
        max_effective: 0,
        coord_walk: CoordWalk::default(),
        task_calls,
        top_level: Vec::new(),
        message_child,
        canonical_ranks_cache: OnceLock::new(),
        proven_last: Mutex::new(HashMap::new()),
    };
    if layout
        .message_parent
        .iter()
        .flatten()
        .any(|index| *index as usize >= layout.parent_call_ids.len())
    {
        return Ok(None);
    }
    let transcript = transcript_path(data_dir, session_id)?;
    if checksum != layout_cache_digest(&layout)
        || !offsets_are_valid(&layout)
        || !prefix_ends_on_line_boundary(&transcript, file_len)?
        || !offsets_look_like_scan(&transcript, &layout)?
    {
        return Ok(None);
    }
    layout.rebuild_top_level();
    layout.derive_effective_coords();
    Ok(Some(layout))
}

fn offsets_are_valid(layout: &TranscriptLayout) -> bool {
    if layout
        .message_offsets
        .windows(2)
        .any(|pair| pair[0] >= pair[1])
        || layout
            .compaction_offsets
            .windows(2)
            .any(|pair| pair[0] >= pair[1])
        || layout.message_parent.len() != layout.message_offsets.len()
        || layout.message_announce.len() != layout.message_offsets.len()
        || layout.message_anchor.len() != layout.message_offsets.len()
        || (!layout.message_child.is_empty()
            && layout.message_child.len() != layout.message_offsets.len())
    {
        return false;
    }
    let mut messages = layout.message_offsets.iter().copied().peekable();
    let mut compactions = layout.compaction_offsets.iter().copied().peekable();
    let mut previous = None;
    loop {
        let next_message = messages.peek().copied();
        let next_compaction = compactions.peek().copied();
        let next = match (next_message, next_compaction) {
            (None, None) => break,
            (Some(message), Some(compaction)) if message == compaction => return false,
            (Some(message), Some(compaction)) if message < compaction => {
                messages.next();
                message
            }
            (Some(_), Some(compaction)) => {
                compactions.next();
                compaction
            }
            (Some(message), None) => {
                messages.next();
                message
            }
            (None, Some(compaction)) => {
                compactions.next();
                compaction
            }
        };
        if next >= layout.file_len || previous.is_some_and(|offset| offset >= next) {
            return false;
        }
        previous = Some(next);
    }
    true
}

fn prefix_ends_on_line_boundary(path: &Path, file_len: u64) -> Result<bool> {
    if file_len == 0 {
        return Ok(true);
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(file_len - 1))?;
    let mut byte = [0u8; 1];
    Ok(file.read_exact(&mut byte).is_ok() && byte[0] == b'\n')
}

fn offsets_look_like_scan(path: &Path, layout: &TranscriptLayout) -> Result<bool> {
    let head = layout
        .message_offsets
        .first()
        .map(|offset| (*offset, "message"))
        .into_iter()
        .chain(
            layout
                .compaction_offsets
                .first()
                .map(|offset| (*offset, "compaction")),
        );
    for (offset, kind) in head {
        if offset >= layout.file_len {
            return Ok(false);
        }
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(offset))?;
        let mut prefix = [0u8; 4096];
        let read = BufReader::new(file).read(&mut prefix)?;
        let text = String::from_utf8_lossy(&prefix[..read]);
        let sniffed = sniff_line_kind(text.trim_end());
        if sniffed != Some(kind) && !(kind == "message" && sniffed == Some("child_ref")) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn hash_text(digest: &mut Sha256, text: &str) {
    digest.update((text.len() as u64).to_le_bytes());
    digest.update(text.as_bytes());
}

fn layout_cache_digest(layout: &TranscriptLayout) -> String {
    let mut digest = Sha256::new();
    digest.update(LAYOUT_CACHE_MAGIC.as_bytes());
    digest.update(LAYOUT_CACHE_VERSION.as_bytes());
    match &layout.identity {
        FileIdentity::Available {
            platform,
            volume_id,
            file_id,
        } => {
            digest.update(platform.as_bytes());
            digest.update(volume_id.to_le_bytes());
            digest.update(file_id);
        }
        FileIdentity::Unavailable => digest.update(b"unavailable"),
    }
    digest.update(layout.file_len.to_le_bytes());
    digest.update((layout.message_offsets.len() as u64).to_le_bytes());
    digest.update((layout.compaction_offsets.len() as u64).to_le_bytes());
    for offset in layout
        .message_offsets
        .iter()
        .chain(&layout.compaction_offsets)
    {
        digest.update(offset.to_le_bytes());
    }
    digest.update((layout.message_parent.len() as u64).to_le_bytes());
    for parent in &layout.message_parent {
        digest.update(parent.map_or(u32::MAX, |index| index).to_le_bytes());
    }
    digest.update((layout.message_announce.len() as u64).to_le_bytes());
    for order in &layout.message_announce {
        digest.update(order.to_le_bytes());
    }
    digest.update((layout.message_anchor.len() as u64).to_le_bytes());
    for anchor in &layout.message_anchor {
        digest.update(anchor.to_le_bytes());
    }
    digest.update((layout.parent_call_ids.len() as u64).to_le_bytes());
    for call_id in &layout.parent_call_ids {
        hash_text(&mut digest, call_id);
    }
    digest.update((layout.task_calls.len() as u64).to_le_bytes());
    for task in &layout.task_calls {
        digest.update((task.message_index as u64).to_le_bytes());
        hash_text(&mut digest, &task.call_id);
        match &task.delegation_id {
            Some(id) => {
                digest.update([1u8]);
                hash_text(&mut digest, id);
            }
            None => digest.update([0u8]),
        }
        match &task.resume {
            Some(id) => {
                digest.update([1u8]);
                hash_text(&mut digest, id);
            }
            None => digest.update([0u8]),
        }
        digest.update([task.nested_parent as u8]);
    }
    digest.update((layout.message_child.len() as u64).to_le_bytes());
    for (index, meta) in layout.message_child.iter().enumerate() {
        digest.update((index as u64).to_le_bytes());
        match meta {
            Some(meta) => {
                digest.update([1u8]);
                digest.update(meta.gen.to_le_bytes());
                digest.update(meta.off.to_le_bytes());
                digest.update(meta.len.to_le_bytes());
                hash_text(&mut digest, &meta.pay);
                hash_text(&mut digest, &meta.id);
                match &meta.nested_parent {
                    Some(id) => {
                        digest.update([1u8]);
                        hash_text(&mut digest, id);
                    }
                    None => digest.update([0u8]),
                }
                match &meta.hint {
                    Some(hint) => {
                        digest.update([1u8]);
                        hash_text(
                            &mut digest,
                            &serde_json::to_string(hint).unwrap_or_default(),
                        );
                    }
                    None => digest.update([0u8]),
                }
                match &meta.call_id {
                    Some(id) => {
                        digest.update([1u8]);
                        hash_text(&mut digest, id);
                    }
                    None => digest.update([0u8]),
                }
                match &meta.tool_name {
                    Some(id) => {
                        digest.update([1u8]);
                        hash_text(&mut digest, id);
                    }
                    None => digest.update([0u8]),
                }
            }
            None => digest.update([0u8]),
        }
    }
    hex::encode(digest.finalize())
}

pub(super) fn store_layout_cache(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
) -> Result<()> {
    if layout.file_len < LAYOUT_CACHE_MIN_LEN || !layout.identity.is_available() {
        return Ok(());
    }
    let path = transcript_path(data_dir, session_id)?;
    let metadata = fs::metadata(&path)?;
    if metadata.len() != layout.file_len || file_identity(&path, &metadata) != layout.identity {
        return Ok(());
    }
    let cache = layout_cache_path(data_dir, session_id)?;
    // Unique O_EXCL temp (never a fixed name through `File::create`): a
    // planted symlink at a predictable temp path must not redirect the write.
    let tmp = super::super::child_pack::unique_tmp_path(&cache.with_extension("layout.tmp"));
    {
        let mut writer = BufWriter::new(super::super::child_pack::create_new_file(&tmp)?);
        writeln!(writer, "{LAYOUT_CACHE_MAGIC} {LAYOUT_CACHE_VERSION}")?;
        layout.identity.write_tokens(&mut writer)?;
        writeln!(writer, "{}", layout.file_len)?;
        writeln!(
            writer,
            "{} {}",
            layout.message_offsets.len(),
            layout.compaction_offsets.len()
        )?;
        for offsets in [&layout.message_offsets, &layout.compaction_offsets] {
            for (index, offset) in offsets.iter().enumerate() {
                if index % 8 == 7 {
                    writeln!(writer, "{offset}")?;
                } else {
                    write!(writer, "{offset} ")?;
                }
            }
            if !offsets.is_empty() && offsets.len() % 8 != 0 {
                writeln!(writer)?;
            }
        }
        writeln!(writer, "ownership {}", layout.message_parent.len())?;
        for (index, parent) in layout.message_parent.iter().enumerate() {
            if index % 16 == 15 {
                writeln!(writer, "{}", parent.map_or(u32::MAX, |index| index))?;
            } else {
                write!(writer, "{} ", parent.map_or(u32::MAX, |index| index))?;
            }
        }
        if !layout.message_parent.is_empty() && !layout.message_parent.len().is_multiple_of(16) {
            writeln!(writer)?;
        }
        writeln!(writer, "announce {}", layout.message_announce.len())?;
        for (index, order) in layout.message_announce.iter().enumerate() {
            if index % 16 == 15 {
                writeln!(writer, "{order}")?;
            } else {
                write!(writer, "{order} ")?;
            }
        }
        if !layout.message_announce.is_empty() && !layout.message_announce.len().is_multiple_of(16)
        {
            writeln!(writer)?;
        }
        writeln!(writer, "anchor {}", layout.message_anchor.len())?;
        for (index, anchor) in layout.message_anchor.iter().enumerate() {
            if index % 16 == 15 {
                writeln!(writer, "{anchor}")?;
            } else {
                write!(writer, "{anchor} ")?;
            }
        }
        if !layout.message_anchor.is_empty() && !layout.message_anchor.len().is_multiple_of(16) {
            writeln!(writer)?;
        }
        writeln!(writer, "pool {}", layout.parent_call_ids.len())?;
        for call_id in &layout.parent_call_ids {
            writeln!(writer, "{}", hex::encode(call_id.as_bytes()))?;
        }
        writeln!(writer, "tasks {}", layout.task_calls.len())?;
        for task in &layout.task_calls {
            writeln!(
                writer,
                "{}",
                serde_json::json!({
                    "messageIndex": task.message_index,
                    "callId": task.call_id,
                    "delegationId": task.delegation_id,
                    "resume": task.resume,
                    "nestedParent": task.nested_parent,
                })
            )?;
        }
        let childref_count = layout
            .message_child
            .iter()
            .filter(|meta| meta.is_some())
            .count();
        writeln!(writer, "childrefs {childref_count}")?;
        for (index, meta) in layout.message_child.iter().enumerate() {
            if let Some(meta) = meta {
                writeln!(
                    writer,
                    "{}",
                    serde_json::json!({
                        "messageIndex": index,
                        "gen": meta.gen,
                        "off": meta.off,
                        "len": meta.len,
                        "pay": meta.pay,
                        "id": meta.id,
                        "callId": meta.call_id,
                        "toolName": meta.tool_name,
                        "nestedParent": meta.nested_parent,
                        "childFactsHint": meta.hint,
                    })
                )?;
            }
        }
        writeln!(writer, "checksum {}", layout_cache_digest(layout))?;
        writer.flush()?;
        writer.get_ref().sync_data()?;
    }
    swap_into_place(&tmp, &cache)
}
