//! Bounded-page divider resolution from the parent (main) projection.
//!
//! The slow branch of `bounded_window_compactions` (in `sessions.rs`)
//! resolves a page's dividers against the *full mixed line*: it re-reads
//! the whole transcript sequentially (materializing every packed child
//! body), dedupes it, overlays Task snapshots, and re-verifies the whole
//! compaction chain. That path stays the semantic oracle - it is where
//! selection (`select_bounded_dividers`) and reprojection
//! (`projection_of_records`) are defined - and every shape this module
//! cannot prove equivalent falls back to it unchanged.
//!
//! Equivalence is proven in layers, each a decline (never an error):
//!
//! * Resolution: `checkpoint_proof::needs_full_read` is the scheme and
//!   anchor judge. When it answers `false` over the parent slice, every
//!   record decides from that slice - legacy-mixed, unknown-tag, and
//!   child-anchored records all force the full read.
//! * Dedupe identity: the full-line live projection collapses duplicate
//!   ids keep-last at the first slot, parents and children together. A
//!   packed child carrying a parent row's id (at any position, anchor
//!   or not) therefore rewrites that parent's slot body and can drop a
//!   proof the parent slice alone would keep. The gate compares the
//!   recorded packed ids against the parent id set itself, so any such
//!   collision declines. Duplicate parent ids decline for the same
//!   reason.
//! * Placement: parent-slice positions are compared in place of
//!   full-line positions by the shared selection rule. A page whose
//!   edges are packed-child rows is declined before the projection
//!   is even read (`page_edge_is_packed_child`, used by the caller to
//!   pick the memo's lightweight oracle domain): the gate below
//!   would reject it anyway. That is sound
//!   only for the ids placement can reach (page rows, through and
//!   first-kept and logical anchors): a packed child sharing one of
//!   those ids would claim its full-line slot, so those collisions
//!   decline too. A logical anchor naming a child row, or a page
//!   bounded by child rows, likewise declines - after the dedupe
//!   identity above, a missing logical id is a deleted id, which the
//!   shared rule places by its physical boundary exactly as the slow
//!   path does.
//! * Coordinates: the layout's per-row coordinate arrays are a cached
//!   scan of the same file, so they are trusted here only after being
//!   bound twice over: the layout's stored coords must be the shared
//!   walk's derivation over its stored announce sequence, and every
//!   parent row's stamps - read from the rows themselves, never
//!   re-parsed - must equal the layout's slots. The one remaining
//!   forward pass over the file replays only the scan's own checks:
//!   the per-line kind sequence must put parents exactly on the
//!   layout's top-level slots and packed children exactly on its
//!   recorded refs, re-derived field for field; lines the scan does
//!   not index (`session`, `revision`, `revision_live`, unknown
//!   kinds) are skipped exactly as the scan and the sequential oracle
//!   skip them. The
//!   projection built for reprojection is then the layout-wide twin of
//!   `projection_of_records` (full announce sequence, effective coords
//!   derived by the shared walk), first-occurrence over the parent
//!   rows - which the dedupe gate makes identical to first occurrence
//!   over the full line for every id a served divider can name.
//! * Overlay: the parent slice is snapshot-overlaid before resolving,
//!   exactly as a full live read presents it, so proof validation sees
//!   the same rows. The memo store gate probes this slice: a running
//!   parent row blocks retention (the key does not pin the sidecar),
//!   while a running child row cannot shape the admitted answer and
//!   blocks nothing here; the slow branch keeps its conservative
//!   raw-full-line rule. See `bounded_compaction_memo`.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::transcripts::prefix_digest;
use crate::transcripts::{self, CompactionRecord, MessageRecord, TranscriptLayout};

use super::checkpoint_proof;
use super::CoordProjection;

/// Whether the page edges alone disqualify the parent projection:
/// either bound names a packed child the layout recorded. When this
/// holds the fast path is *guaranteed* to decline - the gate's
/// placement sweep rejects packed placement ids, and the parent
/// slice has no such row to place the bound by - so callers may
/// decide eligibility from the layout alone, before paying for the
/// projection read, and route the guaranteed-oracle answer through
/// the memo's lightweight fingerprint domain. This never answers a
/// page by itself; it only skips work whose outcome is already
/// decided, and the gate re-checks everything on the pages it lets
/// through. Edge metas with an empty recorded id cannot be matched
/// to a page bound by name, so they do not decide eligibility here
/// (the gate declines them after the projection, as before).
pub(crate) fn page_edge_is_packed_child(
    layout: &TranscriptLayout,
    page_first: &str,
    page_last: &str,
) -> bool {
    layout
        .message_child
        .iter()
        .flatten()
        .any(|meta| !meta.id.is_empty() && (meta.id == page_first || meta.id == page_last))
}

/// Whether the parent projection can answer for this chain and page.
///
/// This is the complete equivalence gate; the entry point below declines
/// (falls back) on every `false`. `layout` is the caller-selected page
/// layout, `main_raw` the parent projection's raw rows in physical
/// order, and `filed` the chain that projection carried.
pub(crate) fn main_projection_can_answer(
    layout: &TranscriptLayout,
    main_raw: &[MessageRecord],
    filed: &[CompactionRecord],
    page_first: &str,
    page_last: &str,
) -> bool {
    // Shape: the projection must be exactly the layout's parent rows,
    // in order, none of them packed-child owner lines.
    let top_level = layout.top_level_indices();
    if main_raw.len() != top_level.len() {
        return false;
    }
    if top_level
        .iter()
        .any(|&index| layout.child_ref(index).is_some())
    {
        return false;
    }
    // Every non-parent physical row must be a packed child whose id the
    // layout recorded. An inline non-parent row (an unmigrated legacy
    // child) carries an id this module cannot see without reading it,
    // so its presence declines the fast path outright.
    let top_set: HashSet<usize> = top_level.iter().copied().collect();
    for index in 0..layout.message_count() {
        if top_set.contains(&index) {
            continue;
        }
        match layout.child_ref(index) {
            Some(meta) if !meta.id.is_empty() => {}
            _ => return false,
        }
    }
    // The slice must actually be the parent slice the digest hashes.
    if main_raw
        .iter()
        .any(|record| !prefix_digest::is_main_row(record))
    {
        return false;
    }
    // Stamp binding, in memory: the projection already parsed these
    // rows in full, so the layout's announce/anchor slots are checked
    // against the rows themselves (the scan's normalization: absent or
    // non-positive stamps are 0). A stale or tampered slot therefore
    // declines without any second parse of the parent lines. What
    // this cannot see - a line-kind change that keeps the stamps - is
    // exactly what the structural pass below binds.
    for (record, &physical) in main_raw.iter().zip(top_level.iter()) {
        if record.announce_order.filter(|v| *v > 0).unwrap_or(0) != layout.announce_order(physical)
            || record.context_anchor.filter(|v| *v > 0).unwrap_or(0)
                != layout.context_anchor(physical)
        {
            return false;
        }
    }
    // Dedupe identity, parent side: duplicate parent ids would make
    // the full-line dedupe keep the newest body at the first slot; the
    // fast path does not reproduce that collapse.
    let mut parent_ids: HashSet<&str> = HashSet::with_capacity(main_raw.len());
    for record in main_raw {
        if !parent_ids.insert(record.id.as_str()) {
            return false;
        }
    }
    // Dedupe identity, child side: a packed child carrying ANY parent
    // id rewrites that id's slot in the full-line dedupe (keep-last
    // body at the first slot), which changes the parent subsequence
    // the main proof hashes - anchor or not, page edge or not. The
    // gate therefore compares every recorded packed id against the
    // parent id set itself, not just against the anchors.
    for meta in layout.message_child.iter().flatten() {
        if parent_ids.contains(meta.id.as_str()) {
            return false;
        }
    }
    // Placement reach: the shared selection rule compares positions of
    // the ids it can reach (page rows and through/first-kept/logical
    // anchors). After the dedupe gate above, none of those ids can be
    // a packed child's id - but a logical anchor naming a packed child
    // would place by the child's full-line slot, which the parent
    // slice cannot reproduce, so it declines here outright instead of
    // relying on the collision sweep alone.
    let mut placement_ids: HashSet<&str> = HashSet::new();
    placement_ids.insert(page_first);
    placement_ids.insert(page_last);
    for record in filed {
        placement_ids.insert(record.through_message_id.as_str());
        if let Some(id) = record.first_kept_message_id.as_deref() {
            placement_ids.insert(id);
        }
        if let Some(id) = record.logical_through_message_id.as_deref() {
            placement_ids.insert(id);
        }
        if let Some(source) = record.source.as_ref() {
            placement_ids.insert(source.through_message_id.as_str());
        }
    }
    let packed_ids: HashSet<&str> = layout
        .message_child
        .iter()
        .flatten()
        .map(|meta| meta.id.as_str())
        .collect();
    if placement_ids.iter().any(|id| packed_ids.contains(id)) {
        return false;
    }
    // The chain's filing keys must be unambiguous for the shared
    // selection rule's mapping: a repeated (id, created_at) pair would
    // make its first-match semantics differ between slices, and a
    // repeated compaction id would make the page's carried records
    // ambiguous. Both decline.
    let mut filed_pairs: HashSet<(&str, &str)> = HashSet::with_capacity(filed.len());
    let mut filed_ids: HashSet<&str> = HashSet::with_capacity(filed.len());
    for record in filed {
        if !filed_pairs.insert((record.id.as_str(), record.created_at.as_str())) {
            return false;
        }
        if !filed_ids.insert(record.id.as_str()) {
            return false;
        }
    }
    // Coordinate consistency: reprojection reads the layout's stored
    // effective coords, which are a cache of the shared walk over the
    // stored announce sequence. A layout whose stored coords are not
    // exactly that derivation (stale, half-extended, or hand-built
    // with the raw-rule fallback) cannot prove its coordinates here,
    // so it declines even when every stamp below binds to the bytes.
    if layout.message_count() > 0
        && layout.effective_coords
            != transcripts::layout::effective_coords_of(&layout.message_announce)
    {
        return false;
    }
    // A source-less filed record quarantines in resolution, but its
    // presence also poisons position/coordinate shortcuts this module
    // cannot prove equivalent for a partially-quarantined chain (a
    // later sourced record's placement reaches the same selection the
    // oracle proves over the full line): decline to the oracle, which
    // stays the semantic authority for every such shape. The memo
    // never stores a fast-path answer for them either, because the
    // gate runs before any store.
    if filed.iter().any(|record| record.source.is_none()) {
        return false;
    }
    // Scheme and anchor completeness, decided by the same proof
    // judgment every other main-projection caller uses: legacy-mixed,
    // unknown tags, missing through/first-kept parent anchors, and
    // child anchors all force the full read.
    !checkpoint_proof::needs_full_read(main_raw, filed, None)
}

/// Build the [`CoordProjection`] the fast path reprojects with: the
/// layout-wide twin of `projection_of_records` over the full physical
/// announce sequence, first-occurrence restricted to parent rows.
///
/// Sound only under the gate: parent ids are unique and no packed
/// child carries one, so first occurrence over the parent rows is
/// first occurrence over the full line for every parent id. Effective
/// coords come from the layout's derived array, which the entry point
/// has already bound to the bytes read (see module docs); the overlap
/// verdict is the layout's own, computed over the same derive.
/// `parent_rows` is zipped with `top_level` by the caller - the gate
/// proved the lengths equal.
fn projection_of_parents(
    layout: &TranscriptLayout,
    top_level: &[usize],
    parent_rows: &[MessageRecord],
) -> CoordProjection {
    let mut coord_by_id: HashMap<String, i64> = HashMap::with_capacity(parent_rows.len());
    let mut position_by_id: HashMap<String, crate::transcripts::CanonicalPosition> =
        HashMap::with_capacity(parent_rows.len());
    for (record, &physical) in parent_rows.iter().zip(top_level.iter()) {
        coord_by_id
            .entry(record.id.clone())
            .or_insert_with(|| layout.effective_coord(physical));
        position_by_id
            .entry(record.id.clone())
            .or_insert_with(|| layout.canonical_position(physical));
    }
    CoordProjection::from_parts(coord_by_id, position_by_id, layout.coords_overlap())
}

/// Replay the layout scan's own structural checks against the bytes
/// in the file. Returns `false` on any mismatch - the caller then
/// declines to the full-line oracle, whose reading needs no layout.
///
/// One forward pass, per physical row, in file order:
///
/// * a `message` line must sit exactly on the layout's next
///   top-level slot - so a same-length edit that turns a packed
///   child's ref line into a `message` line (or the reverse) is
///   caught here even though no parent stamp moved;
/// * a `child_ref` line must sit on the next physical slot and
///   re-derive the layout's recorded ref exactly (gen/off/len/pay,
///   id, call id, tool name, nested parent, and hint), and its stamps
///   must equal the layout's slot values;
/// * `session`, `compaction`, `revision`, `revision_live`, and
///   unknown-kind lines
///   are skipped uncounted - the same lines the layout scan does not
///   index and the sequential oracle does not count as messages, so
///   their presence never forces a decline;
/// * a torn final line, an undecodable ref, or a slot count that
///   runs out either way declines.
///
/// Parent stamps are deliberately NOT re-parsed here: the projection
/// already decoded those rows in full, and the gate checks the
/// layout's slots against the rows it read. An edit behind a packed
/// child's frame stays invisible by design - the gate has declined
/// every id such a frame could collide with, and its ref line is
/// bound above.
fn layout_kinds_match_file(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    top_level: &[usize],
) -> bool {
    let Ok(path) = transcripts::transcript_path(data_dir, session_id) else {
        return false;
    };
    let Ok(file) = std::fs::File::open(&path) else {
        return false;
    };
    let mut reader = std::io::BufReader::new(file);
    use std::io::BufRead;
    let mut line = String::new();
    let mut message_index = 0usize;
    let mut parents_seen = 0usize;
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return false,
        }
        if !line.ends_with('\n') {
            // Torn tail: the layout excludes it and the fast path's
            // exact-length check has already declined grown files;
            // reaching here means the file shrank mid-read.
            return false;
        }
        let trimmed = line.trim_end();
        match transcripts::sniff_line_kind(trimmed) {
            Some("session")
            | Some("compaction")
            | Some("revision")
            | Some("revision_live")
            | None => {}
            Some("message") => {
                if top_level.get(parents_seen) != Some(&message_index) {
                    // A message line where the layout recorded a
                    // packed child (or past its parent slots): the
                    // shape no longer describes the file.
                    return false;
                }
                parents_seen += 1;
                message_index += 1;
            }
            Some("child_ref") => {
                let Some(meta) = layout.child_ref(message_index) else {
                    return false;
                };
                let Ok(reference) = crate::transcripts::child_pack::parse_ref_line(trimmed) else {
                    return false;
                };
                if reference.meta_index() != *meta {
                    return false;
                }
                if reference.announce_order.filter(|v| *v > 0).unwrap_or(0)
                    != layout.announce_order(message_index)
                    || reference.context_anchor.filter(|v| *v > 0).unwrap_or(0)
                        != layout.context_anchor(message_index)
                {
                    return false;
                }
                message_index += 1;
            }
            Some(_) => return false,
        }
    }
    message_index == layout.message_count() && parents_seen == top_level.len()
}

/// Resolve a bounded page's dividers from the parent projection, or
/// decline (`None`) to the slow full-line branch.
///
/// On success returns the served dividers (already reprojected) plus
/// the memo store gate for the parent slice. Every internal doubt -
/// including a projection read error, which the sequential oracle
/// tolerates differently - is a decline, never an error: the slow
/// path reproduces the original answer and surfaces the original
/// failure exactly as before this module existed.
pub(crate) fn bounded_window_compactions_from_main(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    page_first: &str,
    page_last: &str,
    carried: &[CompactionRecord],
) -> Option<(Vec<CompactionRecord>, bool)> {
    // A torn or grown tail is excluded (or not yet described) by the
    // layout but included by the sequential oracle, so an indexed read
    // cannot vouch for it. The exact-length check is the same one the
    // memo key applies; mtime or identity alone never qualifies.
    let path = transcripts::transcript_path(data_dir, session_id).ok()?;
    let metadata = std::fs::metadata(&path).ok()?;
    if metadata.len() != layout.file_len {
        return None;
    }
    // Parent projection through the layout index: parent rows plus the
    // complete chain, zero packed-child I/O. A decode failure here
    // declines - the sequential reader skips malformed lines instead
    // of failing, and that tolerance stays the oracle's.
    let read = transcripts::read_session_projection(
        data_dir,
        session_id,
        transcripts::SessionProjection::Main,
    )
    .ok()?;
    let main_raw = read.messages;
    let filed = read.compactions;
    if filed.len() != layout.compaction_offsets.len() {
        return None;
    }
    if !main_projection_can_answer(layout, &main_raw, &filed, page_first, page_last) {
        return None;
    }
    // Bind the caller-selected layout (whose coordinate arrays the
    // reprojection below consumes) to the file's line structure; the
    // gate above already bound its stamps to the rows just read.
    if !layout_kinds_match_file(data_dir, session_id, layout, layout.top_level_indices()) {
        return None;
    }
    // The live parent slice: no duplicate ids survive the gate, so
    // dedupe is the identity here; the snapshot overlay applies
    // exactly as a full live read would present these rows.
    let mut live = main_raw.clone();
    transcripts::snapshots::overlay(data_dir, session_id, &mut live).ok()?;
    // The memo store gate: the same probe as the slow branch (see
    // `bounded_compaction_memo::overlay_may_change_records`), here
    // applied to the parent slice alone - the only rows this answer
    // was computed from, and the only rows the overlay can shape
    // into it. A running parent row therefore blocks retention
    // (computed fresh above, never retained); a running child row
    // cannot shape a main-proof answer the gate admitted, so it
    // blocks neither the computation nor retention here (the slow
    // path, which judges the raw full line, still declines both).
    let overlay_may_change = super::bounded_compaction_memo::overlay_may_change_records(&main_raw);
    let store_gate = !overlay_may_change;
    // A proof filed while a covered Task row still read `running`
    // names the launch bytes, which the live slice above has since
    // replaced with the settlement snapshot; resolving the live
    // slice alone would drop such a checkpoint the oracle keeps.
    // Carry the raw derivation alongside exactly as the full paths
    // do: `main_raw` is already that derivation here (the gate
    // proved parent ids unique, so dedupe is the identity). With no
    // running row the overlay cannot have changed anything, so the
    // raw pass is skipped and resolution stays single-pass.
    let raw_records = overlay_may_change.then_some(main_raw.as_slice());
    let resolved = checkpoint_proof::resolve_chain_with_overlay(&live, raw_records, &filed).ok()?;
    let boundary = |id: &str| live.iter().position(|record| record.id == id);
    // The page rows must be parent rows this slice can place; a page
    // bounded by child rows keeps the full-line placement oracle.
    let first = boundary(page_first)?;
    let last = boundary(page_last)?;
    let selected =
        super::select_bounded_dividers(&filed, &resolved, &boundary, first, last, carried)?;
    // Re-read only the selected divider lines through the caller's
    // layout, then bind them to the projection's filed records: a
    // stale layout whose offsets now name a different record (same
    // count, different bytes) declines instead of serving a mixture.
    if selected
        .iter()
        .any(|&index| index >= layout.compaction_offsets.len())
    {
        return None;
    }
    let offsets: Vec<u64> = selected
        .iter()
        .map(|&index| layout.compaction_offsets[index])
        .collect();
    let served_read = transcripts::read_transcript_indices_with_layout(
        data_dir,
        session_id,
        layout,
        &[],
        &offsets,
    )
    .ok()?;
    let mut served = served_read.compactions;
    if served.len() != selected.len() {
        return None;
    }
    for (record, &index) in served.iter().zip(selected.iter()) {
        if record != &filed[index] {
            return None;
        }
    }
    projection_of_parents(layout, layout.top_level_indices(), &main_raw).apply(&mut served);
    Some((served, store_gate))
}
