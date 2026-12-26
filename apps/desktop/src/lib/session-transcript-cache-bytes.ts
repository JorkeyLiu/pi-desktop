/**
 * Estimated-byte accounting for cached session transcripts.
 *
 * The session transcript cache keeps a count cap, but rows are not
 * uniform: a bounded page can carry up to 64 KiB of content per row plus
 * structured tool payloads, so twenty entries can differ in size by
 * orders of magnitude. This module prices a transcript in transparent
 * estimated bytes so the cache can also hold a byte budget. The estimate
 * is deliberately not JSON serialization length and not RSS: it is a
 * conservative structural walk with fixed per-value overheads.
 *
 * Scheme (all sizes in estimated bytes):
 * - string: 32 + 2 x UTF-16 code units (JavaScript strings are UTF-16;
 *   two bytes per code unit is the honest floor, plus a header slot).
 * - number / boolean / bigint / function / symbol: 16 (one slot).
 * - null / undefined: 8.
 * - array: 64 overhead + 16 per element slot + each element's estimate.
 * - plain object: 64 overhead + per enumerable own string key
 *   (32 + 2 x key code units + the value's estimate).
 * - ArrayBuffer / typed views: 64 + byteLength.
 *
 * Identity-aware incrementality: results are memoized in a WeakMap keyed
 * by object identity, covering both whole `UiMessage` rows and nested
 * structured values (tool args/results, attachments, usage, ...). Rows
 * are immutable snapshots in this codebase (every writer replaces a row
 * object instead of mutating it), so an unchanged row's payload is never
 * re-traversed or re-read.
 *
 * The running transcript total does NOT live here: a full pass over every
 * row reference on each stream frame would repeat the array scan the
 * snapshot registry exists to avoid. Instead `session-transcript-updates`
 * seeds `estimatedTranscriptBytes` into each registered snapshot from the
 * helpers below (in the same loop that already indexes the rows) and
 * advances it by the changed rows only, exactly like
 * `projectedChildCount`. This module stays a pure, import-free pricing
 * leaf (no dependency on the snapshot registry) so the registry can
 * import it without a cycle. `estimateTranscriptBytes` remains the
 * one-pass fallback for arrays no snapshot was ever registered for.
 * A sub-object shared by several rows is counted once per referring row:
 * that over-counts shared memory, which is the conservative direction
 * for a budget. Cyclic graphs get a 16-byte back-reference per cycle
 * edge, and a computation that touched a cycle is not memoized.
 *
 * The memo is a WeakMap, so it never retains an evicted transcript.
 */

export const SESSION_TRANSCRIPT_CACHE_BYTE_BUDGET = 64 * 1024 * 1024;

const STRING_OVERHEAD = 32;
const SLOT_BYTES = 16;
const EMPTY_BYTES = 8;
const REFERENCE_BYTES = 16;
const OBJECT_OVERHEAD = 64;
const ARRAY_OVERHEAD = 64;
const ARRAY_SLOT_BYTES = 16;
const KEY_OVERHEAD = 32;

/** Array overhead plus one slot per element — the length-dependent part
 * of a transcript estimate, shared so the snapshot registry and the
 * fallback pass can never drift into two different formulas. */
export function transcriptArrayBaseBytes(length: number): number {
  return ARRAY_OVERHEAD + ARRAY_SLOT_BYTES * length;
}

/** Estimated bytes of one transcript row (see module header). The row
 * identity memo makes repeated pricing of an unchanged row a lookup. */
export function estimateTranscriptRowBytes(message: unknown): number {
  return estimateValueBytes(message);
}

const estimateByIdentity = new WeakMap<object, number>();

type PendingEstimate = { value: object; bytes: number };

function estimateValue(
  value: unknown,
  stack: Set<object>,
  pending: PendingEstimate[],
  state: { cyclic: boolean },
): number {
  if (value === null || value === undefined) return EMPTY_BYTES;
  switch (typeof value) {
    case "string":
      return STRING_OVERHEAD + 2 * value.length;
    case "number":
    case "boolean":
    case "bigint":
    case "function":
    case "symbol":
      return SLOT_BYTES;
    case "object":
      break;
    default:
      return SLOT_BYTES;
  }

  const memoized = estimateByIdentity.get(value);
  if (memoized !== undefined) return memoized;
  if (stack.has(value)) {
    state.cyclic = true;
    return REFERENCE_BYTES;
  }

  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return OBJECT_OVERHEAD + value.byteLength;
  }

  stack.add(value);
  let bytes: number;
  if (Array.isArray(value)) {
    bytes = ARRAY_OVERHEAD + ARRAY_SLOT_BYTES * value.length;
    for (let index = 0; index < value.length; index++) {
      bytes += estimateValue(value[index], stack, pending, state);
    }
  } else {
    bytes = OBJECT_OVERHEAD;
    for (const key of Object.keys(value)) {
      bytes +=
        KEY_OVERHEAD +
        2 * key.length +
        estimateValue(
          (value as Record<string, unknown>)[key],
          stack,
          pending,
          state,
        );
    }
  }
  stack.delete(value);
  pending.push({ value, bytes });
  return bytes;
}

/**
 * Estimated bytes of one arbitrary payload value (a row, a nested tool
 * result, ...). Object identities are memoized across calls; see the
 * module header for the scheme and its immutability assumption.
 */
export function estimateValueBytes(value: unknown): number {
  const pending: PendingEstimate[] = [];
  const state = { cyclic: false };
  const bytes = estimateValue(value, new Set(), pending, state);
  if (!state.cyclic) {
    for (const { value: seen, bytes: seenBytes } of pending) {
      estimateByIdentity.set(seen, seenBytes);
    }
  }
  return bytes;
}

/**
 * Estimated bytes of one transcript array in a single full pass: array
 * overhead plus each row's estimate. This is the fallback for arrays
 * with no registered snapshot; registered lineages read the scalar the
 * snapshot registry maintains instead of paying this scan per frame.
 * The total is exactly the snapshot scalar's: same base formula, same
 * per-row pricing, shared sub-objects counted per referring row.
 */
export function estimateTranscriptBytes(messages: readonly unknown[]): number {
  let bytes = transcriptArrayBaseBytes(messages.length);
  for (const message of messages) {
    bytes += estimateTranscriptRowBytes(message);
  }
  return bytes;
}
