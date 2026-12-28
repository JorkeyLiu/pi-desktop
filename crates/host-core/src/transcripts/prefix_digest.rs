//! Single-pass cumulative prefix digests for compaction validation.
//!
//! The digest format is unchanged: SHA-256 over, for each row in order,
//! `serde_json(record)` followed by a newline, rendered as
//! `sha256:<hex>`. A checkpoint filed against a prefix therefore keeps
//! validating against exactly the same rows it validated against before
//! this helper existed.
//!
//! Computing one digest per anchor from scratch re-serializes and
//! re-hashes the shared prefix for every anchor. [`prefix_digests`]
//! instead walks the rows once, cloning the hasher at each requested
//! anchor to snapshot the cumulative digest there, so N anchors over a
//! row list cost one serialization and one hash update per row (up to
//! the last row actually needed) rather than one pass per anchor.
//! Callers that validate several checkpoints against the same records
//! — resolving a chain, capturing a source snapshot, verifying an
//! append — compute the digests for every anchor they need (plus the
//! optional tail) in one call and then look them up here.

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result};
use sha2::{Digest, Sha256};

use super::MessageRecord;

/// Tag of the main-only (v1) proof scheme: `sha256-main-v1:<hex>`. The tag
/// rides inside the existing `prefixDigest` string, so the wire shape of
/// `CompactionSource` does not change; dispatch is by tag alone.
pub const MAIN_PROOF_TAG: &str = "sha256-main-v1";

/// Domain seed hashed before the first row of a main-only proof, so a v1
/// digest can never equal a legacy digest over the same visible rows (a
/// prefix with no child rows hashes identically under both row sequences).
const MAIN_PROOF_DOMAIN: &[u8] = b"pi-desktop:prefix-digest:main-v1\n";

/// Which row sequence a filed `prefixDigest` was computed over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrefixProofScheme {
    /// Legacy mixed proof (`sha256:<hex>`): every live row, children included.
    Mixed,
    /// Main-only proof (`sha256-main-v1:<hex>`): parent rows only.
    Main,
}

/// The scheme a filed digest names, or `None` for a string no scheme owns.
/// An unknown digest never validates under either scheme; callers must not
/// fall back to treating it as legacy.
pub fn proof_scheme(digest: &str) -> Option<PrefixProofScheme> {
    if digest
        .strip_prefix(MAIN_PROOF_TAG)
        .is_some_and(|rest| rest.strip_prefix(':').is_some_and(|hex| !hex.is_empty()))
    {
        Some(PrefixProofScheme::Main)
    } else if digest
        .strip_prefix("sha256:")
        .is_some_and(|hex| !hex.is_empty())
    {
        Some(PrefixProofScheme::Mixed)
    } else {
        None
    }
}

/// Whether a row belongs to the parent (main) history: its `meta` carries
/// no string `parentToolCallId`. This is the layout's top-level definition,
/// so a main-only physical read and this filter select the same rows.
pub fn is_main_row(record: &MessageRecord) -> bool {
    record
        .meta
        .as_ref()
        .and_then(|meta| meta.get("parentToolCallId"))
        .and_then(serde_json::Value::as_str)
        .is_none()
}

/// Digests captured by one [`prefix_digests`] pass over a row list.
#[derive(Debug, Default)]
pub struct PrefixDigests {
    by_anchor: HashMap<String, Option<String>>,
    tail: Option<String>,
}

impl PrefixDigests {
    /// Digest of the prefix ending at the *first* row whose id is
    /// `anchor`, matching the single-anchor convenience wrapper's first-slot semantics.
    ///
    /// `None` when no row carries that id — and likewise when `anchor`
    /// was not among the anchors requested from [`prefix_digests`], so
    /// callers must only query anchors they requested.
    pub fn digest_for(&self, anchor: &str) -> Option<&str> {
        self.by_anchor
            .get(anchor)
            .and_then(|digest| digest.as_deref())
    }

    /// Digest of the whole row list, when the tail was requested.
    /// `None` when it was not.
    pub fn tail(&self) -> Option<&str> {
        self.tail.as_deref()
    }
}

/// Digest of the ordered durable prefix ending at `anchor`.
///
/// Every row enters as its canonical JSON form, so identity, order *and*
/// payload are covered: a row whose body is replaced in place — same id, same
/// position, different text — invalidates a checkpoint filed against the old
/// text instead of silently validating against it. `serde_json` maps are
/// ordered, so the encoding is stable across reads of the same record.
///
/// The caller passes the projection it actually read (`live_records`), so
/// duplicate ids are already collapsed onto their newest row and accepted Task
/// snapshots already folded in. `None` when the anchor row is not present.
#[cfg(test)]
pub fn prefix_digest(records: &[MessageRecord], anchor: &str) -> Result<Option<String>> {
    Ok(prefix_digests(records, &[anchor], false)?
        .digest_for(anchor)
        .map(str::to_owned))
}

/// Digest of an ordered row list, each row hashed in full.
#[cfg(test)]
pub fn prefix_digest_of(records: &[MessageRecord]) -> Result<String> {
    match prefix_digests(records, &[], true)?
        .tail()
        .map(str::to_owned)
    {
        Some(tail) => Ok(tail),
        None => anyhow::bail!("tail digest requested but not produced"),
    }
}

// Test-only count of rows actually serialized by the production
// encoders below, per thread. Lets workload tests assert encoding
// counts directly instead of inferring them from outputs. Compiled
// only into test builds; production encoding pays nothing for it.
// (Plain comment: rustdoc ignores doc comments on macro invocations.)
#[cfg(test)]
thread_local! {
    static ROW_ENCODE_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Reset this thread's row-encode counter to zero.
#[cfg(test)]
pub(crate) fn reset_row_encode_count() {
    ROW_ENCODE_COUNT.with(|count| count.set(0));
}

/// Take this thread's row-encode counter, resetting it to zero.
#[cfg(test)]
pub(crate) fn take_row_encode_count() -> usize {
    ROW_ENCODE_COUNT.with(|count| count.take())
}

fn encode_row_for_digest(record: &MessageRecord) -> Result<Vec<u8>> {
    #[cfg(test)]
    {
        ROW_ENCODE_COUNT.with(|count| count.set(count.get() + 1));
    }
    serde_json::to_vec(record).context("encode transcript row for prefix digest")
}

/// Capture the prefix digest at each anchor in `anchors`, plus the
/// digest of the whole list when `include_tail` is set, in a single
/// pass over `records`.
///
/// Anchors resolve at their first occurrence, exactly as
/// the single-anchor convenience wrapper resolves them; an anchor with no matching row
/// captures `None` and costs no hashing beyond the rows other anchors
/// (or the tail) still need. Duplicate anchors in the request are
/// captured once. When no anchor is requested and the tail is not
/// wanted, or when every requested anchor is missing and the tail is
/// not wanted, no row is serialized or hashed at all. An empty row
/// list with a requested tail yields the digest of the empty input,
/// as the tail-digest convenience wrapper of an empty list always has.
pub fn prefix_digests(
    records: &[MessageRecord],
    anchors: &[&str],
    include_tail: bool,
) -> Result<PrefixDigests> {
    prefix_digests_with(records, anchors, include_tail, encode_row_for_digest)
}

/// Capture main-only (v1) digests: the same single pass over the parent-only
/// subsequence of `records`. `records` may be a full mixed list or an
/// already-main-only list; child rows are filtered here either way, so a
/// projection carrying extra child structural rows still proves on parent
/// rows only. Anchors resolve at their first occurrence *within the main
/// subsequence*; a child-row anchor captures `None`. Digests are tagged
/// [`MAIN_PROOF_TAG`] and domain-seeded, so they never equal a legacy digest.
pub fn prefix_digests_main(
    records: &[MessageRecord],
    anchors: &[&str],
    include_tail: bool,
) -> Result<PrefixDigests> {
    prefix_digests_scheme(records, anchors, include_tail, true, encode_row_for_digest)
}

fn prefix_digests_with(
    records: &[MessageRecord],
    anchors: &[&str],
    include_tail: bool,
    encode_row: impl Fn(&MessageRecord) -> Result<Vec<u8>>,
) -> Result<PrefixDigests> {
    prefix_digests_scheme(records, anchors, include_tail, false, encode_row)
}

fn prefix_digests_scheme(
    records: &[MessageRecord],
    anchors: &[&str],
    include_tail: bool,
    main_only: bool,
    encode_row: impl Fn(&MessageRecord) -> Result<Vec<u8>>,
) -> Result<PrefixDigests> {
    // The row sequence this scheme hashes. Legacy keeps every row; main-only
    // keeps the parent subsequence. Indices below are positions in this
    // sequence, which is exactly the first-occurrence semantics each scheme
    // was filed under.
    let rows: Vec<&MessageRecord> = if main_only {
        records
            .iter()
            .filter(|record| is_main_row(record))
            .collect()
    } else {
        records.iter().collect()
    };
    let render = |digest: &[u8]| {
        if main_only {
            format!("{MAIN_PROOF_TAG}:{}", hex::encode(digest))
        } else {
            format!("sha256:{}", hex::encode(digest))
        }
    };
    // First index of each requested anchor, from one id-only scan:
    // `position` semantics, so a duplicated id anchors at its first slot.
    let mut first_index: HashMap<&str, usize> = HashMap::new();
    if !anchors.is_empty() {
        let wanted: HashSet<&str> = anchors.iter().copied().collect();
        let mut remaining = wanted.len();
        for (index, record) in rows.iter().enumerate() {
            if remaining == 0 {
                break;
            }
            let id = record.id.as_str();
            if wanted.contains(id) && !first_index.contains_key(id) {
                first_index.insert(id, index);
                remaining -= 1;
            }
        }
    }

    // Rows past the last needed capture are never serialized or hashed.
    let last_anchor_end = first_index.values().max().map(|index| index + 1);
    let needed = if include_tail {
        rows.len()
    } else {
        last_anchor_end.unwrap_or(0)
    };

    let mut digests = PrefixDigests {
        by_anchor: anchors
            .iter()
            .map(|anchor| ((*anchor).to_owned(), None))
            .collect(),
        tail: None,
    };
    if needed == 0 && anchors.is_empty() && !include_tail {
        return Ok(digests);
    }

    // Anchor ids to snapshot when the cumulative hasher reaches them.
    let mut capture_at: HashMap<usize, Vec<&str>> = HashMap::new();
    for (anchor, index) in &first_index {
        capture_at.entry(*index).or_default().push(anchor);
    }

    let mut hasher = Sha256::new();
    if main_only {
        hasher.update(MAIN_PROOF_DOMAIN);
    }
    for (index, record) in rows[..needed].iter().enumerate() {
        let row = encode_row(record)?;
        hasher.update(row);
        hasher.update(b"\n");
        if let Some(anchored) = capture_at.get(&index) {
            // Cloning the hasher snapshots the cumulative state without
            // disturbing the pass that continues to later rows.
            let snapshot = render(&hasher.clone().finalize());
            for anchor in anchored {
                digests
                    .by_anchor
                    .insert((*anchor).to_owned(), Some(snapshot.clone()));
            }
        }
    }
    if include_tail {
        digests.tail = Some(render(&hasher.finalize()));
    }
    Ok(digests)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::Cell;

    const EMPTY_DIGEST: &str =
        "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    // Golden values from the original per-anchor algorithm, for the
    // fixture `golden_records()` below. Pinned so a change in the
    // encoding (field order, newline, hex rendering) fails loudly
    // instead of silently invalidating filed checkpoints.
    const GOLDEN_M1: &str =
        "sha256:924d5fbed4d1153988697b1cbf31562e284702235286738760b9b65238e374eb";
    const GOLDEN_M2: &str =
        "sha256:e6a725e439c3636fe0fe3c82eb4c96d074c29c65119880351b7abf12bd152820";
    const GOLDEN_TAIL: &str =
        "sha256:0118cfc5bbbcb78053bcc021bf80c187aa2d7940fa3466bd0a2a81440a7ffaa2";

    fn record(id: &str, text: &str) -> MessageRecord {
        MessageRecord {
            id: id.into(),
            role: "user".into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type": "text", "text": text }]),
            meta: None,
            created_at: "2026-07-26T00:00:00.000Z".into(),
            announce_order: None,
            context_anchor: None,
        }
    }

    fn golden_records() -> Vec<MessageRecord> {
        vec![
            record("m1", "one"),
            record("m2", "two"),
            record("m3", "three"),
        ]
    }

    fn five_records() -> Vec<MessageRecord> {
        (1..=5)
            .map(|index| record(&format!("m{index}"), &format!("body {index}")))
            .collect()
    }

    /// The original algorithm, restated independently: a fresh hasher
    /// per anchor over the prefix through the anchor's first slot.
    fn reference_prefix_digest(records: &[MessageRecord], anchor: &str) -> Option<String> {
        let end = records.iter().position(|record| record.id == anchor)?;
        let mut hasher = Sha256::new();
        for record in &records[..=end] {
            hasher.update(serde_json::to_vec(record).unwrap());
            hasher.update(b"\n");
        }
        Some(format!("sha256:{}", hex::encode(hasher.finalize())))
    }

    fn reference_tail(records: &[MessageRecord]) -> String {
        let mut hasher = Sha256::new();
        for record in records {
            hasher.update(serde_json::to_vec(record).unwrap());
            hasher.update(b"\n");
        }
        format!("sha256:{}", hex::encode(hasher.finalize()))
    }

    #[test]
    fn golden_digests_match_the_original_algorithm() {
        let records = golden_records();
        assert_eq!(prefix_digest(&records, "m1").unwrap().unwrap(), GOLDEN_M1);
        assert_eq!(prefix_digest(&records, "m2").unwrap().unwrap(), GOLDEN_M2);
        assert_eq!(prefix_digest_of(&records).unwrap(), GOLDEN_TAIL);
        assert_eq!(prefix_digest(&records, "missing").unwrap(), None);

        let digests = prefix_digests(&records, &["m1", "m2", "m3"], true).unwrap();
        assert_eq!(digests.digest_for("m1"), Some(GOLDEN_M1));
        assert_eq!(digests.digest_for("m2"), Some(GOLDEN_M2));
        assert_eq!(digests.tail(), Some(GOLDEN_TAIL));
    }

    #[test]
    fn every_anchor_and_tail_matches_the_reference_algorithm() {
        let records = five_records();
        let anchors = ["m1", "m3", "m5", "m2", "missing", "", "m3"];
        for include_tail in [false, true] {
            let digests = prefix_digests(&records, &anchors, include_tail).unwrap();
            for anchor in anchors {
                assert_eq!(
                    digests.digest_for(anchor).map(str::to_owned),
                    reference_prefix_digest(&records, anchor),
                    "anchor {anchor:?} (include_tail={include_tail})",
                );
            }
            if include_tail {
                assert_eq!(digests.tail(), Some(reference_tail(&records).as_str()));
            } else {
                assert_eq!(digests.tail(), None);
            }
        }
        // The last anchor and the tail are the same prefix.
        let digests = prefix_digests(&records, &["m5"], true).unwrap();
        assert_eq!(digests.digest_for("m5"), digests.tail());
    }

    #[test]
    fn duplicate_ids_anchor_at_the_first_slot_but_the_tail_hashes_every_row() {
        let records = vec![
            record("m1", "first"),
            record("m2", "two"),
            record("m1", "second"),
        ];
        let digests = prefix_digests(&records, &["m1"], true).unwrap();
        assert_eq!(
            digests.digest_for("m1").map(str::to_owned),
            reference_prefix_digest(&records, "m1"),
            "the anchor covers only through the first m1",
        );
        assert_eq!(
            digests.tail(),
            Some(reference_tail(&records).as_str()),
            "the tail covers every physical row, duplicates included",
        );
        assert_ne!(digests.digest_for("m1"), digests.tail());
    }

    #[test]
    fn empty_and_missing_anchors_keep_their_semantics() {
        let no_records: Vec<MessageRecord> = Vec::new();
        let digests = prefix_digests(&no_records, &["m1"], true).unwrap();
        assert_eq!(digests.digest_for("m1"), None);
        assert_eq!(digests.tail(), Some(EMPTY_DIGEST));
        assert_eq!(prefix_digest_of(&no_records).unwrap(), EMPTY_DIGEST);
        assert_eq!(prefix_digest(&no_records, "m1").unwrap(), None);

        let digests = prefix_digests(&no_records, &["m1"], false).unwrap();
        assert_eq!(digests.digest_for("m1"), None);
        assert_eq!(digests.tail(), None);
    }

    #[test]
    fn wrappers_match_the_reference_algorithm() {
        for records in [golden_records(), five_records(), Vec::new()] {
            assert_eq!(
                prefix_digest_of(&records).unwrap(),
                reference_tail(&records)
            );
            for anchor in ["m1", "m3", "m5", "missing"] {
                assert_eq!(
                    prefix_digest(&records, anchor).unwrap(),
                    reference_prefix_digest(&records, anchor),
                    "anchor {anchor:?}",
                );
            }
        }
    }

    /// Run the pass with an encoder that counts serializations, so the
    /// cost is proven structurally instead of by timing.
    fn counted(
        records: &[MessageRecord],
        anchors: &[&str],
        include_tail: bool,
    ) -> (PrefixDigests, usize) {
        let encodes = Cell::new(0);
        let digests = prefix_digests_with(records, anchors, include_tail, |record| {
            encodes.set(encodes.get() + 1);
            serde_json::to_vec(record).context("encode transcript row for prefix digest")
        })
        .unwrap();
        (digests, encodes.get())
    }

    #[test]
    fn a_multi_anchor_pass_serializes_each_needed_row_once() {
        let records = five_records();
        // Anchors at m1 and m3, no tail: rows m1..=m3 are serialized
        // once each. The original per-anchor algorithm serialized
        // 1 + 3 = 4 rows here; stopping at the last anchor (rather
        // than hashing the tail) keeps m4/m5 out entirely.
        let (digests, encodes) = counted(&records, &["m1", "m3"], false);
        assert_eq!(encodes, 3);
        assert_eq!(
            digests.digest_for("m3").map(str::to_owned),
            reference_prefix_digest(&records, "m3"),
        );

        // Duplicate and missing anchors add no serializations.
        let (_, encodes) = counted(&records, &["m2", "m2", "missing", "m4"], false);
        assert_eq!(encodes, 4);

        // Requesting the tail extends the same single pass to the end.
        let (digests, encodes) = counted(&records, &["m1", "m3"], true);
        assert_eq!(encodes, 5);
        assert_eq!(digests.tail(), Some(reference_tail(&records).as_str()));
    }

    #[test]
    fn no_digest_needed_means_no_serialization_or_hashing() {
        let records = five_records();
        let (digests, encodes) = counted(&records, &[], false);
        assert_eq!(encodes, 0);
        assert_eq!(digests.tail(), None);

        // Anchors that match nothing need no rows when no tail is wanted.
        let (digests, encodes) = counted(&records, &["missing", "also-missing"], false);
        assert_eq!(encodes, 0);
        assert_eq!(digests.digest_for("missing"), None);

        // An empty list's tail is the empty hash, computed over zero rows.
        let (digests, encodes) = counted(&[], &[], true);
        assert_eq!(encodes, 0);
        assert_eq!(digests.tail(), Some(EMPTY_DIGEST));
    }

    fn child_record(id: &str, text: &str) -> MessageRecord {
        let mut record = record(id, text);
        record.meta = Some(json!({ "parentToolCallId": "task-1" }));
        record
    }

    /// Reference main-only digest, restated independently of the pass.
    fn reference_main_digest(records: &[MessageRecord], anchor: &str) -> Option<String> {
        let main: Vec<&MessageRecord> = records.iter().filter(|r| is_main_row(r)).collect();
        let end = main.iter().position(|r| r.id == anchor)?;
        let mut hasher = Sha256::new();
        hasher.update(MAIN_PROOF_DOMAIN);
        for record in &main[..=end] {
            hasher.update(serde_json::to_vec(record).unwrap());
            hasher.update(b"\n");
        }
        Some(format!(
            "{MAIN_PROOF_TAG}:{}",
            hex::encode(hasher.finalize())
        ))
    }

    #[test]
    fn main_digests_hash_only_the_parent_subsequence() {
        let records = vec![
            record("m1", "one"),
            child_record("c1", "child"),
            record("m2", "two"),
            child_record("c2", "trailing child"),
        ];
        let digests = prefix_digests_main(&records, &["m1", "m2", "c1"], true).unwrap();
        assert_eq!(
            digests.digest_for("m2").map(str::to_owned),
            reference_main_digest(&records, "m2")
        );
        assert_eq!(
            digests.digest_for("c1"),
            None,
            "child anchors never resolve"
        );
        // Tail = last parent row, and a child mutation cannot move any digest.
        assert_eq!(digests.digest_for("m2"), digests.tail());
        let mut mutated = records.clone();
        mutated[1] = child_record("c1", "CHANGED");
        mutated[3] = child_record("c2", "CHANGED");
        let after = prefix_digests_main(&mutated, &["m2"], true).unwrap();
        assert_eq!(after.tail(), digests.tail());
        // The same rows prove differently (and tagged) under the legacy scheme.
        assert_ne!(
            prefix_digest(&records, "m2").unwrap().unwrap(),
            digests.digest_for("m2").unwrap()
        );
    }

    #[test]
    fn main_and_mixed_tags_never_cross_validate() {
        // No children at all: row sequences coincide, tags + domain must not.
        let records = golden_records();
        let legacy = prefix_digest(&records, "m2").unwrap().unwrap();
        let main = prefix_digests_main(&records, &["m2"], false)
            .unwrap()
            .digest_for("m2")
            .unwrap()
            .to_owned();
        assert_ne!(legacy, main);
        assert_eq!(proof_scheme(&legacy), Some(PrefixProofScheme::Mixed));
        assert_eq!(proof_scheme(&main), Some(PrefixProofScheme::Main));
        assert_eq!(proof_scheme("sha256-main-v2:abc"), None);
        assert_eq!(proof_scheme("md5:abc"), None);
        assert_eq!(proof_scheme(""), None);
        assert_eq!(proof_scheme("sha256:"), None);
    }

    #[test]
    fn main_tail_of_no_parent_rows_is_the_seeded_empty_digest() {
        let records = vec![child_record("c1", "child")];
        let digests = prefix_digests_main(&records, &["c1"], true).unwrap();
        assert_eq!(digests.digest_for("c1"), None);
        assert!(digests.tail().unwrap().starts_with("sha256-main-v1:"));
        assert_ne!(digests.tail(), Some(EMPTY_DIGEST));
    }
}
