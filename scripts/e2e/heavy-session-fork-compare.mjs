// Fork canonicalization — the ONE rule used by both the preserved
// whole-array `canonicalForkTranscript` (operations module) and the
// bounded streamed compare in this file. Extracted mechanically from
// heavy-session-product-operations.mjs; behavior is unchanged.
//
// The host fork is an anchored clone with reminted identifiers, never a
// verbatim copy: `clone_records_for_fork` / `clone_compaction_for_fork`
// (crates/host-core/src/sessions.rs) and the pasted-file rewrite
// (crates/host-core/src/sessions/fork_files.rs) define exactly what may
// differ. This canonicalizer normalizes ONLY that whitelist, in place
// order, and records every normalized/dropped key — nothing is silently
// discarded:
//   - message row `id`: reminted per row            -> positional placeholder
//   - tool-call ids (`callId`/`toolCallId` anywhere in a row, including
//     the UiMessage top-level `toolCallId` projection of the reminted
//     block value): reminted consistently across the transcript
//     -> first-appearance index. `parentToolCallId`/
//     `nestedParentToolCallId` naming a LOCAL producer (an id that
//     appears as a `callId`/`toolCallId` in this same transcript) are
//     remapped onto that producer's fork id (host
//     `clone_records_for_fork`); a parent id with no local producer
//     (external/truncated-away) stays literal, byte for byte. Locality
//     is decided per side from that side's producer set, so a stale
//     source id leaked into the fork, a rewiring onto the wrong fork
//     producer, or aliasing two source parents onto one fork id all
//     canonicalize differently and fail — never silently pass.
//   - `modelSystem.beforeMessageId/afterMessageId`: remapped via the row
//     map, or removed when unmapped (host behavior)  -> `<msg:i>` / dropped-key record
//   - meta `revisionRootId`/`revisionCount`/`activeRevision`: stripped by
//     the host                                        -> dropped-key record
//   - `tool_call` review `details.review.reversible`: forced false
//   - pasted-file references (source session scratch dir -> child dir):
//     absolute path strings containing `/sessions/<id>/` segment are
//     normalized to a `<session-dir>` placeholder    -> recorded path rewrites
//   - compactions: proven records (`source` present) are dropped by the
//     host; legacy records get a reminted `id`, remapped
//     `firstKeptMessageId`/`throughMessageId`, dropped
//     `throughCoord`/`throughPosition`, and tool-call ids inside
//     `retainedTail` reminted like row blocks.
// Everything else (role, content, thinking, attachments incl. ref/mime/
// size/inlinePath, usage, versions/revision fields not stripped above,
// timestamps, status, order) must match exactly, position by position.

import { createHash } from "node:crypto";

export const TOOL_CALL_ID_KEYS = ["callId", "toolCallId"];
export const PARENT_TOOL_CALL_ID_KEYS = ["parentToolCallId", "nestedParentToolCallId"];
export const REVISION_META_KEYS = ["revisionRootId", "revisionCount", "activeRevision"];

/**
 * The real source->fork tool-call mapping, derived positionally (host
 * `collect_tool_call_ids` order is a HashMap, so first-appearance order
 * on each side is the only stable correspondence — the same one
 * `buildForkMaps` uses). Returns `{ sourceToFork, forkToSource,
 * localSourceParents, externalSourceParents }` where the parent sets
 * classify every `parentToolCallId`/`nestedParentToolCallId` value in
 * the source by whether a producer row in the source carries it.
 * `oneToOne` is false when two distinct source producers map onto one
 * fork id (or vice versa) — an aliasing the host never produces.
 */
export function buildToolCallCorrespondence(sourceMessages, childMessages) {
  const { sourceToolCallIdMap, childToolCallIdMap } = buildForkMaps(sourceMessages, childMessages);
  const sourceIdsByPlaceholder = new Map(
    [...sourceToolCallIdMap.entries()].map(([id, placeholder]) => [placeholder, id]),
  );
  const sourceToFork = new Map();
  const forkToSource = new Map();
  let oneToOne = sourceToolCallIdMap.size === childToolCallIdMap.size;
  for (const [childId, placeholder] of childToolCallIdMap.entries()) {
    const sourceId = sourceIdsByPlaceholder.get(placeholder);
    if (sourceId === undefined) { oneToOne = false; continue; }
    if (forkToSource.has(childId)) oneToOne = false;
    sourceToFork.set(sourceId, childId);
    forkToSource.set(childId, sourceId);
  }
  const localSourceParents = new Set();
  const externalSourceParents = new Set();
  const scanParent = (value) => {
    if (Array.isArray(value)) { value.forEach(scanParent); return; }
    if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        if (PARENT_TOOL_CALL_ID_KEYS.includes(key) && typeof v === "string") {
          (sourceToolCallIdMap.has(v) ? localSourceParents : externalSourceParents).add(v);
        } else {
          scanParent(v);
        }
      }
    }
  };
  sourceMessages.forEach((row) => scanParent(row));
  return { sourceToFork, forkToSource, oneToOne, localSourceParents, externalSourceParents };
}

export function buildForkMaps(sourceMessages, childMessages) {
  const messageIdMap = new Map();
  sourceMessages.forEach((row, i) => {
    if (row?.id && childMessages[i]?.id) messageIdMap.set(row.id, childMessages[i].id);
  });
  const collectToolCallIds = (messages) => {
    const map = new Map();
    const scan = (value) => {
      if (Array.isArray(value)) { value.forEach(scan); return; }
      if (value && typeof value === "object") {
        for (const [key, v] of Object.entries(value)) {
          if (TOOL_CALL_ID_KEYS.includes(key) && typeof v === "string") {
            if (!map.has(v)) map.set(v, `<tool:${map.size}>`);
          } else {
            scan(v);
          }
        }
      }
    };
    messages.forEach((row) => scan(row));
    return map;
  };
  // Positional correspondence: the i-th distinct tool-call id in first-
  // appearance order on the source side is the same logical call as the
  // i-th distinct id on the child side (the host remints consistently).
  return {
    messageIdMap,
    sourceToolCallIdMap: collectToolCallIds(sourceMessages),
    childToolCallIdMap: collectToolCallIds(childMessages),
  };
}

export function canonicalizeForkValue(value, ctx) {
  if (typeof value === "string") {
    let out = value;
    for (const [sourcePath, placeholder] of ctx.pathRewrites) {
      if (out.includes(sourcePath)) { out = out.split(sourcePath).join(placeholder); ctx.notes.pathRewrites += 1; }
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => canonicalizeForkValue(v, ctx));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      if (TOOL_CALL_ID_KEYS.includes(key) && typeof v === "string") {
        out[key] = ctx.toolCallIdMap.get(v) ?? `<tool-unmapped:${v}>`;
      } else if (
        PARENT_TOOL_CALL_ID_KEYS.includes(key) &&
        typeof v === "string" &&
        ctx.toolCallIdMap.has(v)
      ) {
        // Local parent: name the producer positionally. An external
        // parent (no producer on this side) falls through below and
        // stays literal — so a fork that leaks the stale source id
        // for a local parent keeps that literal string while the
        // source side names `<tool:N>`, and equality fails.
        out[key] = ctx.toolCallIdMap.get(v);
        ctx.notes.parentToolCallIdsRemapped += 1;
      } else {
        out[key] = canonicalizeForkValue(v, ctx);
      }
    }
    return out;
  }
  return value;
}

export function canonicalizeForkMessage(row, index, ctx) {
  const out = {};
  for (const [key, value] of Object.entries(row ?? {})) {
    if (key === "id") { out.id = `<msg:${index}>`; continue; }
    if (key === "toolCallId" && typeof value === "string") {
      // Top-level projection of the reminted block callId (host
      // clone_records_for_fork remints block `callId`/`toolCallId`).
      out.toolCallId = ctx.toolCallIdMap.get(value) ?? `<tool-unmapped:${value}>`;
      continue;
    }
    if (PARENT_TOOL_CALL_ID_KEYS.includes(key) && typeof value === "string") {
      // Top-level parent projection of the record meta (UiMessage
      // fields). Local producers (present in this side's tool map)
      // name positionally; external parents stay literal. Nested
      // occurrences (e.g. under `meta`) take the same rule in
      // canonicalizeForkValue.
      if (ctx.toolCallIdMap.has(value)) {
        out[key] = ctx.toolCallIdMap.get(value);
        ctx.notes.parentToolCallIdsRemapped += 1;
      } else {
        out[key] = value;
      }
      continue;
    }
    if (key === "modelSystem" && value && typeof value === "object") {
      const system = {};
      for (const [k, v] of Object.entries(value)) {
        if (k === "beforeMessageId" || k === "afterMessageId") {
          // Source rows name source ids (resolve via the positional
          // map); child rows already name child ids (resolve directly).
          const targetIndex = ctx.resolveMessageIndex(v);
          if (targetIndex === undefined) { ctx.notes.droppedKeys.push(`modelSystem.${k}`); continue; }
          system[k] = `<msg:${targetIndex}>`;
        } else {
          system[k] = canonicalizeForkValue(v, ctx);
        }
      }
      out.modelSystem = system;
      continue;
    }
    if (key === "meta" && value && typeof value === "object" && !Array.isArray(value)) {
      const meta = canonicalizeForkValue(value, ctx);
      for (const k of REVISION_META_KEYS) {
        if (k in meta) { delete meta[k]; ctx.notes.droppedKeys.push(`meta.${k}`); }
      }
      out.meta = meta;
      continue;
    }
    out[key] = canonicalizeForkValue(value, ctx);
  }
  // Host forces tool_call review snapshots non-reversible in the child.
  const blocks = out.contentBlocks ?? out.blocks;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block?.type === "tool_call" && block.result?.details?.review && typeof block.result.details.review === "object") {
        block.result.details.review.reversible = false;
      }
    }
  }
  return out;
}

export function canonicalizeForkCompactions(compactions, ctx) {
  const out = [];
  for (const record of compactions ?? []) {
    if (record?.source) { ctx.notes.droppedProvenCompactions += 1; continue; }
    const copy = {};
    for (const [key, value] of Object.entries(record ?? {})) {
      if (key === "id") { copy.id = `<compaction:${out.length}>`; continue; }
      if (key === "throughCoord" || key === "throughPosition") { ctx.notes.droppedKeys.push(`compaction.${key}`); continue; }
      if (key === "firstKeptMessageId" || key === "throughMessageId") {
        const targetIndex = ctx.resolveMessageIndex(value);
        copy[key] = targetIndex === undefined ? null : `<msg:${targetIndex}>`;
        continue;
      }
      copy[key] = canonicalizeForkValue(value, ctx);
    }
    out.push(copy);
  }
  return out;
}

/**
 * Canonical fork-equivalence form of a stored transcript. The source
 * side is canonicalized with the identity-order maps derived from the
 * child (same positions), so equality means: same rows in the same
 * order with the same canonical content, and every source->child
 * identifier difference explained by the documented whitelist above.
 */
export function canonicalForkTranscript({ sourceMessages, childMessages, sourceCompactions, childCompactions, sourceSessionId, childSessionId }) {
  const { messageIdMap, sourceToolCallIdMap, childToolCallIdMap } = buildForkMaps(sourceMessages, childMessages);
  const childIndexById = new Map(childMessages.map((m, i) => [m?.id, i]));
  const pathRewrites = [];
  if (sourceSessionId && childSessionId && sourceSessionId !== childSessionId) {
    pathRewrites.push([`/sessions/${childSessionId}/`, "/sessions/<session>/"]);
    pathRewrites.push([`/sessions/${sourceSessionId}/`, "/sessions/<session>/"]);
  }
  const makeCtx = (toolCallIdMap, resolveMessageIndex) => ({
    messageIdMap, toolCallIdMap, childIndexById, pathRewrites, resolveMessageIndex,
    notes: { droppedKeys: [], droppedProvenCompactions: 0, pathRewrites: 0, parentToolCallIdsRemapped: 0 },
  });
  const sourceCtx = makeCtx(sourceToolCallIdMap, (id) => childIndexById.get(messageIdMap.get(id)));
  const childCtx = makeCtx(childToolCallIdMap, (id) => childIndexById.get(id));
  const canonicalSource = {
    messages: sourceMessages.map((row, i) => canonicalizeForkMessage(row, i, sourceCtx)),
    compactions: canonicalizeForkCompactions(sourceCompactions, sourceCtx),
  };
  const canonicalChild = {
    messages: childMessages.map((row, i) => canonicalizeForkMessage(row, i, childCtx)),
    compactions: canonicalizeForkCompactions(childCompactions, childCtx),
  };
  const signatures = (messages) => messages.map((m) =>
    createHash("sha256").update(JSON.stringify({ role: m.role, content: m.content, attachments: m.attachments ?? null, toolCalls: m.toolCalls ?? m.tool_calls ?? null })).digest("hex"));
  return {
    canonicalSource,
    canonicalChild,
    equal: JSON.stringify(canonicalSource) === JSON.stringify(canonicalChild),
    sourceSignatures: signatures(canonicalSource.messages),
    childSignatures: signatures(canonicalChild.messages),
    notes: {
      source: sourceCtx.notes,
      child: childCtx.notes,
      messageIdsReminted: messageIdMap.size,
      toolCallIdsReminted: sourceToolCallIdMap.size,
      parentToolCallIdsRemapped: sourceCtx.notes.parentToolCallIdsRemapped,
      pathRewrites: pathRewrites.map(([from, to]) => ({ from, to })),
    },
  };
}

// ---------------------------------------------------------------------------
// Streamed fork comparison over paged reads.
//
// Same transformation, same resolvers, same notes: the ONLY difference
// from canonicalForkTranscript is WHEN canonicalization happens. The
// whole-array form needs two maps first (positional id map; tool-call
// first-appearance maps; id->index) because refs may point forward.
// The streamed form therefore runs one METADATA pass per side that
// builds exactly those maps (retaining ids/tool ids/indexes only), then
// one BODY pass per side that canonicalizes each row with the SAME
// canonicalizeForkMessage and folds rows into rolling hashes. Nothing
// about the rule is forked or masked: `equal` is the conjunction of the
// old equalities (message rows, compactions, and — for the ops
// invariants — the per-row signature sequence), computed without ever
// retaining two canonical clones or a whole-transcript stringify.
//
// Cost, recorded by the caller: 2 metadata visits + 2 body visits per
// fork proof (4 paged passes total), versus 2 unbounded transfers
// before. Each page crosses host->main->renderer->Node once per pass;
// that transfer tax is the deliberate price of bounded retention and is
// NOT claimed as a performance gain before the runtime measurement.
// ---------------------------------------------------------------------------

function noteBucket() {
  return { droppedKeys: [], droppedProvenCompactions: 0, pathRewrites: 0, parentToolCallIdsRemapped: 0 };
}

export function forkPathRewrites(sourceSessionId, childSessionId) {
  const pathRewrites = [];
  if (sourceSessionId && childSessionId && sourceSessionId !== childSessionId) {
    pathRewrites.push([`/sessions/${childSessionId}/`, "/sessions/<session>/"]);
    pathRewrites.push([`/sessions/${sourceSessionId}/`, "/sessions/<session>/"]);
  }
  return pathRewrites;
}

/**
 * METADATA pass for one side: positional ids and tool-call
 * first-appearance map, folded row by row with the same key scan as
 * buildForkMaps (callId/toolCallId string values, depth-first entry
 * order). Retains maps only — no row bodies.
 */
export function createForkMetadataCollector() {
  const ids = [];
  const toolCallIdMap = new Map();
  const scan = (value) => {
    if (Array.isArray(value)) { for (const v of value) scan(v); return; }
    if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        if (TOOL_CALL_ID_KEYS.includes(key) && typeof v === "string") {
          if (!toolCallIdMap.has(v)) toolCallIdMap.set(v, `<tool:${toolCallIdMap.size}>`);
        } else {
          scan(v);
        }
      }
    }
  };
  return {
    ids,
    toolCallIdMap,
    onRow(row) {
      ids.push(row?.id ?? null);
      scan(row);
    },
  };
}

function rowDigestOf(canonicalRow) {
  return createHash("sha256").update(JSON.stringify(canonicalRow)).digest("hex");
}

function signatureDigestOf(canonicalRow) {
  return createHash("sha256").update(JSON.stringify({
    role: canonicalRow.role,
    content: canonicalRow.content,
    attachments: canonicalRow.attachments ?? null,
    toolCalls: canonicalRow.toolCalls ?? canonicalRow.tool_calls ?? null,
  })).digest("hex");
}

function foldDigest(hash, value) {
  hash.update(value);
  hash.update("\n");
}

/**
 * BODY pass comparator. Feed source rows (in order), then child rows
 * (in order), each canonicalized with the shared canonicalizeFork*
 * functions and the SAME resolvers canonicalForkTranscript builds:
 * source refs resolve through the positional id map into child
 * indexes; child refs resolve directly. Equality is decided from
 * rolling hashes over (a) canonical row JSON, (b) per-row signatures,
 * (c) canonical compaction JSON — the exact sequences the whole-array
 * form compares — plus counts. firstDifferingRow is the first index
 * whose canonical row digests differ (digests are retained: 20k hex
 * digests are metadata-scale, not bodies). Notes accumulate exactly
 * as the whole-array form records them.
 */
export function createStreamedForkComparator({ sourceIds, childIds, sourceToolCallIdMap, childToolCallIdMap, sourceSessionId, childSessionId, sourceCompactions, childCompactions }) {
  const messageIdMap = new Map();
  sourceIds.forEach((id, i) => {
    if (id && childIds[i]) messageIdMap.set(id, childIds[i]);
  });
  const childIndexById = new Map(childIds.map((id, i) => [id, i]));
  const pathRewrites = forkPathRewrites(sourceSessionId, childSessionId);
  const sourceNotes = noteBucket();
  const childNotes = noteBucket();
  const sourceCtx = {
    messageIdMap, toolCallIdMap: sourceToolCallIdMap, childIndexById, pathRewrites,
    resolveMessageIndex: (id) => childIndexById.get(messageIdMap.get(id)),
    notes: sourceNotes,
  };
  const childCtx = {
    messageIdMap, toolCallIdMap: childToolCallIdMap, childIndexById, pathRewrites,
    resolveMessageIndex: (id) => childIndexById.get(id),
    notes: childNotes,
  };
  const sourceRowHash = createHash("sha256");
  const childRowHash = createHash("sha256");
  const sourceSigHash = createHash("sha256");
  const childSigHash = createHash("sha256");
  const sourceRowDigests = [];
  const childRowDigests = [];
  let sourceRows = 0;
  let childRows = 0;

  function feedSourceRow(row, index) {
    const canonical = canonicalizeForkMessage(row, index, sourceCtx);
    const digest = rowDigestOf(canonical);
    sourceRowDigests.push(digest);
    foldDigest(sourceRowHash, digest);
    foldDigest(sourceSigHash, signatureDigestOf(canonical));
    sourceRows += 1;
  }
  function feedChildRow(row, index) {
    const canonical = canonicalizeForkMessage(row, index, childCtx);
    const digest = rowDigestOf(canonical);
    childRowDigests.push(digest);
    foldDigest(childRowHash, digest);
    foldDigest(childSigHash, signatureDigestOf(canonical));
    childRows += 1;
  }
  function finish() {
    const canonicalSourceCompactions = canonicalizeForkCompactions(sourceCompactions, sourceCtx);
    const canonicalChildCompactions = canonicalizeForkCompactions(childCompactions, childCtx);
    const compactionsEqual = JSON.stringify(canonicalSourceCompactions) === JSON.stringify(canonicalChildCompactions);
    const rowsEqual = sourceRowHash.digest("hex") === childRowHash.digest("hex");
    const signaturesEqual = sourceSigHash.digest("hex") === childSigHash.digest("hex");
    let firstDifferingRow = -1;
    const shared = Math.min(sourceRowDigests.length, childRowDigests.length);
    for (let i = 0; i < shared; i += 1) {
      if (sourceRowDigests[i] !== childRowDigests[i]) { firstDifferingRow = i; break; }
    }
    if (firstDifferingRow === -1 && sourceRowDigests.length !== childRowDigests.length) firstDifferingRow = shared;
    return {
      equal: rowsEqual && compactionsEqual && sourceRows === childRows,
      rowsEqual,
      signaturesEqual,
      compactionsEqual,
      firstDifferingRow,
      sourceRows,
      childRows,
      notes: {
        source: sourceNotes,
        child: childNotes,
        messageIdsReminted: messageIdMap.size,
        toolCallIdsReminted: sourceToolCallIdMap.size,
        parentToolCallIdsRemapped: sourceNotes.parentToolCallIdsRemapped,
        pathRewrites: pathRewrites.map(([from, to]) => ({ from, to })),
      },
    };
  }
  return { feedSourceRow, feedChildRow, finish };
}
