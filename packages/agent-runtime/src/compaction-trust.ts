/**
 * Startup trust gate for host-served compaction checkpoints.
 *
 * A checkpoint replaces the raw history behind its boundary in model
 * context, so installing a checkpoint the durable line cannot vouch for
 * silently swaps verified history for an unverifiable summary. At cold
 * start the sidecar therefore asks the host, with the opt-in
 * `compactionProvenance` flag on its one unbounded `session.get` read,
 * to declare that the chain it served is the validated chain (ADR 0365
 * decision 2: only the validated chain is served). This module is the
 * runtime-side half of that declaration:
 *
 * - the echo alone never authenticates a chain — an older or foreign
 *   host can repeat the literal `true` — so the chain shape is always
 *   re-checked here: every record carries a mandatory `source`, the
 *   source names the record's own boundary, its digest carries an
 *   established proof tag, and its `baseCheckpointId` names the
 *   previous record in the chain (null for the first) — the same base a
 *   tail capture carries, with no boundary-relative exception;
 * - a missing or malformed echo on a non-empty chain refuses the boot
 *   (fail closed) rather than installing a possibly unsafe cached
 *   chain; an empty chain needs no echo, because the complete raw
 *   history from the same read remains fully usable;
 * - the chain is never silently truncated to a valid prefix. History
 *   may already be prefix-truncated behind the valid prefix, so booting
 *   on an earlier checkpoint after refusing its successor would
 *   resurrect a summary the durable line has superseded. Any invalid
 *   record fails the whole chain.
 *
 * The digest is validated only structurally: the established opaque
 * tags (`sha256:` mixed-legacy, `sha256-main-v1:` main-only, mirroring
 * the host's `proof_scheme`) with a non-empty body. Recomputing the
 * digest against the transcript is the matching Host's job; this gate
 * proves the chain is internally the validated shape, not that its
 * digests still hash the served rows.
 */
import type { ContextCompactionRecord } from "@pi-desktop/shared";

/** The one eligibility rule for the startup provenance opt-in: only the literal `true` opts in. */
export function compactionProvenanceForRead(options: {
  compactionProvenance?: unknown;
}): true | undefined {
  return options.compactionProvenance === true ? true : undefined;
}

/**
 * Whether a `session.get` answer declares a validated compaction chain.
 * Only the literal `true` counts; any other value (absent, `false`, a
 * string) is a legacy or malformed answer and reads as absent. Callers
 * combine this with their own proof that they opted in
 * (`compactionProvenanceForRead`).
 */
export function hasCompactionProvenance(detail: {
  compactionProvenance?: unknown;
}): boolean {
  return detail.compactionProvenance === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a digest string carries an established proof tag with a
 * non-empty body, exactly the host's scheme dispatch (`sha256:` mixed,
 * `sha256-main-v1:` main-only). Unknown tags never validate.
 */
export function isEstablishedPrefixDigest(digest: unknown): boolean {
  if (typeof digest !== "string") return false;
  for (const tag of ["sha256-main-v1:", "sha256:"]) {
    if (digest.startsWith(tag)) return digest.length > tag.length;
  }
  return false;
}

export type TrustedCompactionChainOptions = {
  /**
   * The checkpoint the host served as active. When present, it must be
   * the chain tail: an active checkpoint behind the tail would install
   * a summary the chain itself has already superseded.
   */
  activeCompaction?: ContextCompactionRecord;
};

function refuse(reason: string): never {
  throw new Error(`startup compaction trust refused: ${reason}`);
}

/**
 * Assert that a checkpoint chain is structurally the validated chain:
 * every record carries a mandatory source naming its own boundary with
 * an established digest, the first record is based on null, and every
 * later record's base is strictly the previous record in the chain —
 * the same base a tail capture carries. An anchored capture taken
 * before the current chain tail therefore rejects rather than naming
 * the older checkpoint in force at its boundary. Throws on the first
 * violation; never filters, truncates, or mutates the chain.
 */
export function assertTrustedCompactionChain(
  compactions: readonly ContextCompactionRecord[],
  options: TrustedCompactionChainOptions = {},
): void {
  if (!Array.isArray(compactions)) {
    refuse("the compaction chain is not an array");
  }
  const seenIds = new Set<string>();

  for (let index = 0; index < compactions.length; index += 1) {
    const record: unknown = compactions[index];
    if (!isRecord(record)) refuse(`checkpoint ${index} is not a record`);
    const { id, throughMessageId, source } = record;
    if (typeof id !== "string" || id === "") {
      refuse(`checkpoint ${index} has no checkpoint id`);
    }
    if (seenIds.has(id)) refuse(`checkpoint ${id} appears twice in the chain`);
    seenIds.add(id);
    if (typeof throughMessageId !== "string" || throughMessageId === "") {
      refuse(`checkpoint ${id} has no throughMessageId`);
    }
    if (!isRecord(source)) {
      refuse(`checkpoint ${id} carries no source proof`);
    }
    if (source.throughMessageId !== throughMessageId) {
      refuse(
        `checkpoint ${id} source names another throughMessageId than the checkpoint itself`,
      );
    }
    if (!isEstablishedPrefixDigest(source.prefixDigest)) {
      refuse(`checkpoint ${id} source carries no established prefix digest`);
    }
    const baseCheckpointId = source.baseCheckpointId;
    if (
      typeof baseCheckpointId !== "undefined" &&
      baseCheckpointId !== null &&
      (typeof baseCheckpointId !== "string" || baseCheckpointId === "")
    ) {
      refuse(`checkpoint ${id} source names a malformed baseCheckpointId`);
    }
    if (typeof baseCheckpointId === "undefined") {
      refuse(`checkpoint ${id} source carries no baseCheckpointId`);
    }

    const expectedBase: string | null =
      index === 0 ? null : compactions[index - 1]!.id;
    if (baseCheckpointId !== expectedBase) {
      refuse(
        `checkpoint ${id} source base ${JSON.stringify(baseCheckpointId)} is not the previous record in the chain (${JSON.stringify(expectedBase)})`,
      );
    }
  }

  if (options.activeCompaction !== undefined) {
    const tail = compactions.at(-1);
    if (tail === undefined) {
      refuse("an active compaction was served without a compaction chain");
    }
    if (options.activeCompaction.id !== tail.id) {
      refuse(
        `active compaction ${options.activeCompaction.id} is not the chain tail ${tail.id}`,
      );
    }
  }
}

export type StartupCompactionInput = {
  /** Latest host-served checkpoint, when the host served one. */
  compaction?: ContextCompactionRecord;
  /** Full host-served chain, oldest first, when the host served one. */
  compactions?: readonly ContextCompactionRecord[];
  /** The host's `compactionProvenance` echo from the same read, if any. */
  compactionProvenance?: unknown;
};

/**
 * The cold-start gate: decide whether the compaction chain a
 * `session.get` answer carried may be installed in a new runtime.
 *
 * An empty chain is always allowed — the complete raw history from the
 * same read is served instead. Only an undefined `compactions` reads as
 * absent: any defined non-array value (a lengthless object, null, a
 * string) refuses before chain derivation instead of being read as an
 * empty chain by a `.length` test. A non-empty chain requires the literal
 * `compactionProvenance: true` echo from a read that opted in, and then
 * the full structural chain assertion. Throws to refuse the boot;
 * never drops an invalid suffix and boots on its prefix.
 */
export function assertTrustedStartupCompaction(input: StartupCompactionInput): void {
  if (
    typeof input.compactions !== "undefined" &&
    !Array.isArray(input.compactions)
  ) {
    refuse("the served compactions are not an array");
  }
  const chain = input.compactions?.length
    ? input.compactions
    : input.compaction
      ? [input.compaction]
      : [];
  if (chain.length === 0) return;
  if (input.compactionProvenance !== true) {
    refuse(
      "the host served a compaction chain without compaction provenance (the compactionProvenance echo); refusing to install an unproven chain over the raw history",
    );
  }
  assertTrustedCompactionChain(chain, {
    activeCompaction: input.compaction,
  });
}
