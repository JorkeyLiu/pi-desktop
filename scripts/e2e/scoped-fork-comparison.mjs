// Fork-carries-source assertion for the scoped-history real-Host suite.
//
// The normalization itself is NOT re-derived here: this reuses the
// established exported seam `canonicalForkTranscript` from
// `heavy-session-product-operations.mjs` (the documented host remint
// whitelist: row/tool-call id remints, modelSystem link remap/drop,
// revision-meta stripping, review reversibility, pasted-file session-dir
// rewrites, legacy compaction remints, proven compactions dropped).
// This helper only adds the scoped suite's named data-loss checks on
// top of that seam's full positional equality: row count, unique fork
// ids, the exact one-to-one parent-ref mapping (local parents remapped
// onto the fork producer id, external parents literal), and the exact
// omitted-child body / attachment row at their remapped positions.
import assert from "node:assert/strict";

import { buildToolCallCorrespondence } from "./heavy-session-fork-compare.mjs";
import { canonicalForkTranscript } from "./heavy-session-product-operations.mjs";

export function assertForkCarriesSource({
  sourceRows,
  forkRows,
  sourceCompactions,
  forkCompactions,
  sourceSessionId,
  forkSessionId,
  tokenRowId = "f-c-fill-250",
  tokenBody,
}) {
  assert.equal(
    forkRows.length,
    sourceRows.length,
    "fork copies every physical row (no row lost or added)",
  );
  const canonical = canonicalForkTranscript({
    sourceMessages: sourceRows,
    childMessages: forkRows,
    sourceCompactions,
    childCompactions: forkCompactions,
    sourceSessionId,
    childSessionId: forkSessionId,
  });
  if (!canonical.equal) {
    const at = canonical.canonicalSource.messages.findIndex(
      (row, i) => JSON.stringify(row) !== JSON.stringify(canonical.canonicalChild.messages[i]),
    );
    assert.fail(
      `fork transcript differs from source under remapping at row ${at} ` +
        `(${sourceRows[at]?.id} -> ${forkRows[at]?.id}; ` +
        `compactionsEqual=${JSON.stringify(canonical.canonicalSource.compactions) === JSON.stringify(canonical.canonicalChild.compactions)}): ` +
        `source=${JSON.stringify(canonical.canonicalSource.messages[at] ?? null).slice(0, 400)} ` +
        `fork=${JSON.stringify(canonical.canonicalChild.messages[at] ?? null).slice(0, 400)}`,
    );
  }
  // Explicit pairings the canonical equality already implies, named so
  // a failure reads as the data loss it is, not an opaque diff:
  // identities are reminted but unique, a local parent ref is remapped
  // onto exactly its producer's fork id (never the stale source id,
  // never another producer's id, never an alias shared by two source
  // parents), an external parent ref stays literal, and the omitted
  // child's exact body and the attachment row survive at their
  // remapped positions.
  assert.equal(
    new Set(forkRows.map((row) => row.id)).size,
    forkRows.length,
    "fork row ids are unique",
  );
  const correspondence = buildToolCallCorrespondence(sourceRows, forkRows);
  assert.equal(
    correspondence.oneToOne,
    true,
    "fork tool-call ids are a one-to-one remint of the source producers (no aliasing, split, or added producer)",
  );
  for (const [sourceId, forkId] of correspondence.sourceToFork) {
    assert.notEqual(
      forkId,
      sourceId,
      `fork remints local producer ${sourceId} (no stale source id reused)`,
    );
  }
  const parentRefs = [];
  for (let i = 0; i < sourceRows.length; i += 1) {
    for (const key of ["parentToolCallId", "nestedParentToolCallId"]) {
      const expected = correspondence.sourceToFork.get(sourceRows[i][key]) ?? sourceRows[i][key];
      assert.equal(
        forkRows[i][key],
        expected,
        correspondence.sourceToFork.has(sourceRows[i][key])
          ? `fork row ${i} (${sourceRows[i].id}): ${key} remaps local ${sourceRows[i][key]} -> ${expected}`
          : `fork row ${i} (${sourceRows[i].id}): ${key} stays literal (external ${sourceRows[i][key]})`,
      );
      if (sourceRows[i][key] !== undefined) {
        parentRefs.push({
          rowIndex: i,
          sourceRowId: sourceRows[i].id,
          key,
          sourceParent: sourceRows[i][key],
          forkParent: forkRows[i][key],
          kind: correspondence.sourceToFork.has(sourceRows[i][key]) ? "local-remapped" : "external-literal",
        });
      }
    }
  }
  const tokenIndex = sourceRows.findIndex((row) => row.id === tokenRowId);
  assert(tokenIndex >= 0, "source fixture carries the roundtrip row");
  assert.notEqual(
    forkRows[tokenIndex].id,
    sourceRows[tokenIndex].id,
    "fork remints the roundtrip row id",
  );
  assert.equal(
    forkRows[tokenIndex].content,
    tokenBody,
    "fork carries the exact body the facts page omitted, at the remapped position",
  );
  const attachIndex = sourceRows.findIndex((row) => (row.attachments ?? []).length > 0);
  assert(attachIndex >= 0, "source fixture carries an attachment row");
  assert.deepEqual(
    forkRows[attachIndex].attachments,
    sourceRows[attachIndex].attachments,
    "fork preserves attachments incl. kind/name/ref",
  );
  return {
    rows: sourceRows.length,
    messageIdsReminted: canonical.notes.messageIdsReminted,
    toolCallIdsReminted: canonical.notes.toolCallIdsReminted,
    parentToolCallIdsRemapped: canonical.notes.parentToolCallIdsRemapped,
    toolCallCorrespondence: [...correspondence.sourceToFork.entries()].map(
      ([sourceId, forkId]) => ({ sourceId, forkId }),
    ),
    parentRefs,
    tokenRow: {
      sourceIndex: tokenIndex,
      sourceId: sourceRows[tokenIndex].id,
      forkId: forkRows[tokenIndex].id,
      bodyMatches: true,
    },
    attachmentRow: {
      sourceIndex: attachIndex,
      sourceId: sourceRows[attachIndex].id,
      forkId: forkRows[attachIndex].id,
    },
    compactions: canonical.canonicalChild.compactions.length,
  };
}
