//! Primary Agent identity: the `id` frontmatter field and its grammar.
//!
//! A definition's identity is the document's own `id` field and nothing else.
//! The Markdown file name is an arbitrary OS-valid `.md` name chosen for
//! convenience; it is never an identity source, and no display name, file
//! name, slug, hash, or alias participates in identity. This module owns the
//! grammar both halves of the product validate
//! (`packages/shared/src/primary-agents.ts` mirrors `valid_capability_id`).

use anyhow::{bail, Result};

use crate::agent_capabilities::valid_capability_id;

pub(super) const MAX_ID_CHARS: usize = 64;

/// Legacy session-mode words that `normalizeAgentId` in
/// `packages/shared/src/types/common.ts` folds onto the builtin `default`
/// instance.
///
/// A stored reference that holds one of these words is indistinguishable from
/// the builtin instance, so no document can own one of them as its id: the
/// definition would be unreachable and the reference would silently launch the
/// builtin persona instead. This is a normalization boundary, not reserved
/// vocabulary of the identity model. `default` itself is deliberately *not*
/// reserved — a user `default.md` is the documented way to override the
/// builtin persona.
pub(super) const RESERVED_AGENT_IDS: [&str; 3] = ["plan", "goal", "chat"];

pub(super) fn valid_id(id: &str) -> bool {
    valid_capability_id(id, MAX_ID_CHARS)
}

pub(super) fn is_reserved(id: &str) -> bool {
    RESERVED_AGENT_IDS.contains(&id)
}

/// An id read back from a document: exact, no rewriting.
///
/// A missing, malformed, or reserved `id` means the document is not a primary
/// Agent definition at all; the scan drops it silently rather than deriving an
/// identity from another field.
pub(super) fn normalize_stored(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (valid_id(trimmed) && !is_reserved(trimmed)).then(|| trimmed.to_string())
}

/// Strict validation of a caller-supplied identity for create or rename.
///
/// The value is used exactly as given or rejected: case is part of the
/// grammar, and `../../elsewhere` neither escapes the scope directory nor
/// silently becomes an id the caller did not ask for.
pub(super) fn normalize_new(value: &str) -> Result<String> {
    let trimmed = value.trim();
    if !valid_id(trimmed) {
        bail!(
            "PRIMARY_AGENT_INVALID: id \"{trimmed}\" is not usable; primary agent ids use lowercase ASCII letters, digits, and hyphens, up to {MAX_ID_CHARS} characters"
        );
    }
    if is_reserved(trimmed) {
        bail!(
            "PRIMARY_AGENT_INVALID: id \"{trimmed}\" is a legacy session mode and always means the builtin default instance; choose another id"
        );
    }
    Ok(trimmed.to_string())
}
