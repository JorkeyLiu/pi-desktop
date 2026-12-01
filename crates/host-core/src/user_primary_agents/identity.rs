//! Primary Agent id grammar, derivation, and reserved legacy words.
//!
//! A definition's `id` is the one fact that must stay stable while the user
//! edits a persona, so every id is derived from something durable and the
//! display name is never authoritative. This module owns that derivation and
//! the grammar both halves of the product validate
//! (`packages/shared/src/primary-agents.ts` mirrors `valid_capability_id`).

use anyhow::{bail, Result};

use crate::agent_capabilities::{slugify, valid_capability_id};

pub(super) const MAX_ID_CHARS: usize = 64;

/// Prefix for the stable handle that stands in for display text with no usable
/// ASCII slug: Chinese names, punctuation-only names, Unicode file names, and
/// names that would otherwise land on a reserved legacy word.
const HASHED_ID_PREFIX: &str = "agent-";

/// Legacy session-mode words that `normalizeAgentId` in
/// `packages/shared/src/types/common.ts` folds onto the builtin `agent`.
///
/// A user definition must never own one of these as its id: every compatibility
/// boundary (session rows, scheduled tasks, the renderer picker, the launcher)
/// normalizes them away first, so the definition would be unreachable and a
/// stored reference would silently resolve to the builtin persona instead.
/// `agent` itself is deliberately *not* reserved — a user file with that id is
/// the documented way to override the builtin persona.
pub(super) const RESERVED_AGENT_IDS: [&str; 3] = ["plan", "goal", "chat"];

pub(super) fn valid_id(id: &str) -> bool {
    valid_capability_id(id, MAX_ID_CHARS)
}

pub(super) fn is_reserved(id: &str) -> bool {
    RESERVED_AGENT_IDS.contains(&id)
}

/// FNV-1a 64 over the UTF-8 bytes of `text`.
///
/// A stable one-way transform, not a security primitive: the input is bounded
/// display text or file content and a collision would have to happen between
/// two of at most 64 adopted files.
pub(super) fn digest(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn hashed_id(text: &str) -> String {
    format!("{HASHED_ID_PREFIX}{:016x}", digest(text))
}

/// An id the shared contract can express and no boundary folds away.
fn usable_id(id: &str) -> bool {
    valid_id(id) && !is_reserved(id)
}

/// Lenient normalization of an id that already exists somewhere — a stored
/// session reference, or an id an earlier build wrote from a frontmatter name.
/// Slugs first, so `Co-Pilot`, `code_reviewer`, and `My Agent` still find the
/// file that owns them. Empty means "this text names no definition".
pub(super) fn normalize_reference(value: &str) -> String {
    let slug = slugify(value, MAX_ID_CHARS);
    if usable_id(&slug) {
        slug
    } else {
        String::new()
    }
}

/// Strict normalization of a caller-supplied identity for create.
///
/// A value the grammar cannot express is rejected instead of rewritten, so
/// `../../elsewhere` neither escapes the scope directory nor silently becomes
/// an Agent the caller did not ask for. Case is part of the grammar (`Upper`
/// is rejected, not lowercased), and reserved legacy words are rejected for
/// the same reason: the caller is asking for an id no boundary could resolve.
pub(super) fn normalize_new(value: &str) -> Result<String> {
    let trimmed = value.trim();
    if !valid_id(trimmed) {
        bail!(
            "PRIMARY_AGENT_INVALID: id \"{trimmed}\" is not usable; primary agent ids use lowercase ASCII letters, digits, and hyphens, up to {MAX_ID_CHARS} characters"
        );
    }
    if is_reserved(trimmed) {
        bail!(
            "PRIMARY_AGENT_INVALID: id \"{trimmed}\" is a legacy session mode and always means the builtin agent; choose another id"
        );
    }
    Ok(trimmed.to_string())
}

/// Derived identity for `text` (a display name on create, a file stem on scan).
///
/// A readable ASCII slug when `text` has one and it is not a reserved legacy
/// word, otherwise a hashed handle. Either way the result is stable for the
/// same `text` and can never be an id a compatibility boundary folds away.
pub(super) fn hint(text: &str) -> String {
    let slug = slugify(text, MAX_ID_CHARS);
    if usable_id(&slug) {
        slug
    } else {
        hashed_id(text)
    }
}

/// True when `stem` would have produced a reserved legacy id, so the caller can
/// explain in a diagnostic why the definition is not listed under that word.
pub(super) fn reserved_stem(stem: &str) -> bool {
    let slug = slugify(stem, MAX_ID_CHARS);
    valid_id(&slug) && is_reserved(&slug)
}
