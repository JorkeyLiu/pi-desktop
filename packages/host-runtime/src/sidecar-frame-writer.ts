// Bounded, serialized NDJSON framing for the agent sidecar's stdin.
//
// Private to agent-sidecar.ts (not re-exported from the package index): the
// one place that turns a frame into physical writes. Every writer — proxy
// replies, host notifications, outgoing calls, error replies — goes through
// the single queue below, so frames can never interleave on the wire.
//
// History replies (session.get / session.getCompactionSource) are framed
// incrementally around the plain-JSON containers the host serves: each
// message / compaction record is serialized natively on its own, so a large
// transcript never materializes as one whole-result string or one whole-frame
// Buffer, and no single stdin.write exceeds MAX_FRAME_WRITE_BYTES.

const MAX_FRAME_WRITE_BYTES = 64 * 1024;
// Compile-time string pieces are sliced well under the byte bound; Buffer
// byte-slicing below enforces the bound exactly for multi-byte text.
const STRING_SLICE_CODE_UNITS = 16 * 1024;

export const SIDECAR_FRAME_WRITE_LIMIT_BYTES = MAX_FRAME_WRITE_BYTES;

type WritableSink = {
  write(chunk: Buffer | string, callback?: (error?: Error | null) => void): boolean;
  destroyed?: boolean;
  writable?: boolean;
  destroy(error?: Error): unknown;
};

export type FrameWriterFailure = (error: Error) => void;

/** One lazily-produced piece of a frame. `pieces` may yield strings and Buffers. */
export type FramePieces = Iterable<unknown>;

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Serialize one value natively at its real key, returning its JSON text or
 * undefined when native serialization has no text for it at that position
 * (undefined, functions, symbols, or toJSON(key) returning one of those) —
 * exactly the cases legacy whole-object serialization dropped (object
 * properties) or nulled (array entries). Serializing through a one-property
 * holder makes the native serializer itself apply toJSON(key) with the
 * caller's key (the property name, the array index as a string, or "result"
 * for the frame's result member), so the omit decision is made before any
 * key bytes are emitted and with the same context native would use.
 */
function stringifyValueAt(key: string, value: unknown): string | undefined {
  const text = JSON.stringify({ [key]: value }) as string;
  // An omitted member leaves the empty holder behind.
  if (text === "{}") return undefined;
  const prefix = `{${JSON.stringify(key) as string}:`;
  return text.slice(prefix.length, -1);
}

/** A plain record with no toJSON: native serialization would walk it key by key. */
function isManualRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && typeof value.toJSON !== "function";
}

/** An array with no toJSON: native serialization would walk it entry by entry. */
function isManualArray(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) &&
    typeof (value as { toJSON?: unknown }).toJSON !== "function"
  );
}

/**
 * One framed entry value: native JSON text, manually framed pieces, or null
 * when the entry is omitted at this position. Decided before the entry's key
 * is emitted; a manual generator's pieces run lazily after the key, so a
 * failure inside a nested record still lands mid-frame as before.
 */
type FramedValue = string | Generator<unknown> | null;

function* walkObject(
  record: Record<string, unknown>,
  frameValue: (key: string, entry: unknown) => FramedValue,
): Generator<unknown> {
  yield "{";
  let first = true;
  for (const key of Object.keys(record)) {
    const framed = frameValue(key, record[key]);
    if (framed === null) continue;
    if (!first) yield ",";
    first = false;
    yield* byteSlices(JSON.stringify(key) as string);
    yield ":";
    if (typeof framed === "string") yield* byteSlices(framed);
    else yield* framed;
  }
  yield "}";
}

function* walkArray(
  value: unknown[],
  frameEntry: (index: number, entry: unknown) => string | Generator<unknown>,
): Generator<unknown> {
  yield "[";
  for (let i = 0; i < value.length; i += 1) {
    if (i > 0) yield ",";
    const framed = frameEntry(i, value[i]);
    if (typeof framed === "string") yield* byteSlices(framed);
    else yield* framed;
  }
  yield "]";
}

/** Yield `text` in <=MAX_FRAME_WRITE_BYTES Buffer slices, never splitting a surrogate pair. */
function* byteSlices(text: string): Generator<Buffer> {
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + STRING_SLICE_CODE_UNITS);
    // Never cut between a high and low surrogate: the Buffer encoding of a
    // lone surrogate would corrupt the pair. The next slice resumes at the
    // adjusted end so the pair is never split across slices.
    const lastUnit = text.charCodeAt(end - 1);
    if (end < text.length && lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 1;
    if (end <= start) end = Math.min(text.length, start + STRING_SLICE_CODE_UNITS);
    const buffer = Buffer.from(text.slice(start, end), "utf8");
    start = end;
    // Multi-byte characters can still push a 16K code-unit slice past the byte
    // bound; slicing the encoded Buffer keeps UTF-8 sequences intact.
    for (let offset = 0; offset < buffer.length; offset += MAX_FRAME_WRITE_BYTES) {
      yield buffer.subarray(offset, offset + MAX_FRAME_WRITE_BYTES);
    }
  }
}

/** Native text for one entry at its key, or null when native omits it there. */
function nativeText(key: string, entry: unknown): string | null {
  const text = stringifyValueAt(key, entry);
  return text === undefined ? null : text;
}

/** Frame pieces for an array container: entries serialized one by one, keyed by index. */
function* arrayPieces(value: unknown[]): Generator<unknown> {
  yield* walkArray(value, (index, entry) =>
    nativeText(String(index), entry) ?? "null",
  );
}

/**
 * One compaction record at its key: manual framing for a plain record,
 * native text otherwise. The caller supplies the key ("compactions" entries
 * use their index, the singular "compaction" property its name) so toJSON
 * sees native context and an omitted record is decided before its key.
 */
function frameCompaction(key: string, value: unknown): FramedValue {
  if (!isManualRecord(value)) return nativeText(key, value);
  return compactionPieces(value);
}

/** Compactions are framed per record, with retainedTail streamed per entry. */
function* compactionPieces(value: Record<string, unknown>): Generator<unknown> {
  yield* walkObject(value, (key, entry) => {
    if (key === "retainedTail" && isManualArray(entry)) {
      return arrayPieces(entry);
    }
    return nativeText(key, entry);
  });
}

function* compactionsPieces(value: unknown[]): Generator<unknown> {
  yield* walkArray(value, (index, entry) =>
    frameCompaction(String(index), entry) ?? "null",
  );
}

const SESSION_ARRAY_KEYS = new Set([
  "messages",
  "compactions",
  "historyContext",
  "historyRuns",
  "planHistory",
]);

function* sessionPieces(session: Record<string, unknown>): Generator<unknown> {
  yield* walkObject(session, (key, entry) => {
    if (key === "compactions" && isManualArray(entry)) {
      return compactionsPieces(entry);
    }
    if (key === "compaction") return frameCompaction(key, entry);
    if (SESSION_ARRAY_KEYS.has(key) && isManualArray(entry)) {
      return arrayPieces(entry);
    }
    return nativeText(key, entry);
  });
}

function* sessionGetResultPieces(
  result: Record<string, unknown>,
  // Text of a session carrying its own toJSON, precomputed by the caller at
  // its real key before the frame: reused verbatim (or omitted, when null)
  // so the session's toJSON runs exactly once, as native would call it.
  sessionText?: string | null,
): Generator<unknown> {
  // Iterate the result's own key order exactly as native serialization
  // would, inlining the specialized session framing at the `session` key
  // wherever it actually sits (extra keys may precede or follow it).
  yield* walkObject(result, (key, entry) => {
    if (key === "session") {
      if (sessionText !== undefined) return sessionText;
      if (isManualRecord(entry)) return sessionPieces(entry);
    }
    return nativeText(key, entry);
  });
}

function* compactionSourcePieces(
  result: Record<string, unknown>,
): Generator<unknown> {
  yield* walkObject(result, (key, entry) => {
    if (key === "messages" && isManualArray(entry)) {
      return arrayPieces(entry);
    }
    if (key === "compactions" && isManualArray(entry)) {
      return compactionsPieces(entry);
    }
    return nativeText(key, entry);
  });
}

/**
 * Pieces of one exact legacy reply frame:
 * `{"jsonrpc":"2.0","id":<id>,"result":<result>}` (no trailing newline here;
 * the writer appends it). `id` is serialized natively up front; a result the
 * native serializer refuses (throwing toJSON, bigint, cycles) throws before
 * the caller emits anything, so the legacy error-frame path still applies.
 */
export function* historyReplyPieces(
  id: unknown,
  method: string,
  result: unknown,
): Generator<unknown> {
  const idText = stringifyValueAt("id", id);
  if (idText === undefined) {
    // A reply id with no JSON text (undefined / function / symbol): legacy
    // serialization produced no "id" member at all. Reproduce that by
    // delegating to the legacy whole-frame form with the same semantics.
    yield* byteSlices(
      JSON.stringify({ jsonrpc: "2.0", id, result }) as string,
    );
    return;
  }
  // A result native serialization would consult as a whole (top-level
  // toJSON, bigint, ...) is evaluated at its frame key before the first
  // piece: a throw keeps the legacy error frame, and no JSON text there
  // means native drops the whole "result" member (undefined, function,
  // symbol, or toJSON("result") returning one of those). A manual record
  // always has object text, so it streams without being materialized.
  if (!isManualRecord(result)) {
    const resultText = stringifyValueAt("result", result);
    if (resultText === undefined) {
      yield* byteSlices(`{"jsonrpc":"2.0","id":${idText}}`);
    } else {
      yield* byteSlices(`{"jsonrpc":"2.0","id":${idText},"result":${resultText}}`);
    }
    return;
  }
  // A session carrying its own toJSON is serialized natively as a whole at
  // its real key before the frame (as before, a throw keeps the legacy
  // error-frame path), and that one evaluation is reused for the `session`
  // member below — never re-invoked, so a stateful toJSON runs exactly once
  // and its first return (or omission) is what lands on the wire. A plain
  // session without toJSON keeps the incremental manual framing.
  let sessionText: string | null | undefined;
  if (
    method === "session.get" &&
    isPlainRecord(result.session) &&
    typeof result.session.toJSON === "function"
  ) {
    sessionText = nativeText("session", result.session);
  }
  yield* byteSlices(`{"jsonrpc":"2.0","id":${idText},"result":`);
  if (method === "session.get") {
    yield* sessionGetResultPieces(result, sessionText);
  } else {
    yield* compactionSourcePieces(result);
  }
  // The result pieces already closed the result value; one brace closes the frame.
  yield "}";
}

/**
 * Serialized stdin writer shared by every frame the sidecar emits.
 *
 * Frames are written strictly one at a time: each chunk's write callback is
 * awaited before the next chunk of the same frame — and before the next
 * queued frame — is emitted, so frames never interleave and a slow child
 * applies backpressure instead of unbounded buffering.
 *
 * Failure contract: once any byte of a frame has been emitted, a
 * serialization or write failure rejects the frame, destroys stdin, and
 * reports through `onFailure` (the owner closes the transport); NO error
 * frame is ever appended after a partial frame. Failures while producing
 * the first chunk of a frame reject before anything was emitted, leaving
 * the legacy error-frame path intact. `close()` rejects every queued and
 * in-flight frame and destroys stdin, so no frame promise dangles.
 */
export class SidecarFrameWriter {
  private sink: WritableSink;
  private onFailure: FrameWriterFailure;
  private queue: Array<() => Promise<void>> = [];
  private running = false;
  private closed = false;
  private closeError: Error | null = null;
  private activeReject: ((error: Error) => void) | null = null;
  private emittedBytes = 0;

  constructor(sink: WritableSink, onFailure: FrameWriterFailure) {
    this.sink = sink;
    this.onFailure = onFailure;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private unavailable(): Error {
    return this.closeError ?? new Error("agent sidecar stdin is unavailable");
  }

  /** Queue one whole frame: a single string, or lazily-yielded pieces. */
  writeFrame(frame: string | FramePieces): Promise<void> {
    if (this.closed) return Promise.reject(this.unavailable());
    return new Promise<void>((resolve, reject) => {
      const task = async () => {
        if (this.closed) {
          reject(this.unavailable());
          return;
        }
        let rejectActive: ((error: Error) => void) | null = null;
        const closedSignal = new Promise<never>((_, rej) => {
          rejectActive = rej;
        });
        this.activeReject = rejectActive;
        const emittedBefore = this.emittedBytes;
        try {
          // String frames arrive with the legacy trailing newline already
          // attached; the writer owns the terminator, so strip exactly one.
          const pieces: FramePieces =
            typeof frame === "string"
              ? [frame.endsWith("\n") ? frame.slice(0, -1) : frame]
              : frame;
          for (const piece of pieces) {
            if (this.closed) throw this.unavailable();
            // Count the attempt: a failed first write still put this frame
            // on the wire's failure path, so it must close, not error-frame.
            this.emittedBytes += 1;
            await Promise.race([this.writeChunk(piece), closedSignal]);
          }
          if (this.closed) throw this.unavailable();
          this.emittedBytes += 1;
          await Promise.race([this.writeChunk("\n"), closedSignal]);
          resolve();
        } catch (error) {
          const failure = toError(error);
          const emitted = this.emittedBytes > emittedBefore;
          if (emitted) {
            // Mid-frame failure: the wire now holds a partial frame. Destroy
            // stdin and close the transport; never append anything else.
            this.closed = true;
            this.closeError = failure;
            try {
              this.sink.destroy(failure);
            } catch {
              // The sink is already gone; the failure still propagates.
            }
            this.onFailure(failure);
          }
          reject(failure);
        } finally {
          if (this.activeReject === rejectActive) this.activeReject = null;
        }
      };
      this.queue.push(task);
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const task = this.queue.shift();
        if (!task) break;
        if (this.closed) {
          // A closed writer settles every queued frame instead of dropping it.
          try {
            await task();
          } catch {
            // The task rejected its own frame promise; nothing to surface here.
          }
          continue;
        }
        await task();
      }
    } finally {
      this.running = false;
      if (this.queue.length > 0 && !this.closed) void this.pump();
      else if (this.queue.length > 0) {
        // Closed while pumping stopped: settle the remainder.
        const rest = this.queue.splice(0);
        for (const task of rest) {
          try {
            await task();
          } catch {
            // Settled by the task itself.
          }
        }
      }
    }
  }

  private async writeChunk(piece: unknown): Promise<void> {
    if (this.closed) throw this.unavailable();
    if (this.sink.destroyed || this.sink.writable === false) {
      throw new Error("agent sidecar stdin is unavailable");
    }
    if (Buffer.isBuffer(piece)) {
      // Stream pieces are already <= MAX_FRAME_WRITE_BYTES; slice defensively
      // and await each callback so chunks never pile up unobserved.
      for (let offset = 0; offset < piece.length; offset += MAX_FRAME_WRITE_BYTES) {
        if (this.closed) throw this.unavailable();
        await this.writeOnce(piece.subarray(offset, offset + MAX_FRAME_WRITE_BYTES));
      }
      if (piece.length === 0) await this.writeOnce(piece);
      return;
    }
    const text = typeof piece === "string" ? piece : String(piece);
    if (Buffer.byteLength(text, "utf8") <= MAX_FRAME_WRITE_BYTES) {
      await this.writeOnce(text);
      return;
    }
    // Plain oversized string frame (an outgoing call, a notification):
    // encode per slice, never as one whole-frame Buffer.
    for (const slice of byteSlices(text)) {
      if (this.closed) throw this.unavailable();
      await this.writeOnce(slice);
    }
  }

  private writeOnce(chunk: Buffer | string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed) {
        reject(this.unavailable());
        return;
      }
      if (this.sink.destroyed || this.sink.writable === false) {
        reject(new Error("agent sidecar stdin is unavailable"));
        return;
      }
      let settled = false;
      try {
        this.sink.write(chunk, (error) => {
          if (settled) return;
          settled = true;
          if (error) reject(toError(error));
          else resolve();
        });
      } catch (error) {
        if (!settled) {
          settled = true;
          reject(toError(error));
        }
      }
    });
  }

  /**
   * Reject the in-flight and every queued frame, destroy stdin, and refuse
   * further frames. Idempotent; the first error wins.
   */
  close(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error ?? new Error("agent sidecar stdin is unavailable");
    try {
      this.sink.destroy(this.closeError);
    } catch {
      // Already destroyed.
    }
    const rejectActive = this.activeReject;
    this.activeReject = null;
    rejectActive?.(this.closeError);
    // Queued tasks settle themselves when the pump reaches them: each checks
    // `closed` before emitting and rejects. Drain them now if the pump is
    // idle (it cannot be: a queued task exists only behind a running one,
    // and the active task just rejected via closedSignal).
    if (!this.running) {
      const rest = this.queue.splice(0);
      for (const task of rest) {
        try {
          void task();
        } catch {
          // Settled by the task itself.
        }
      }
    }
  }
}
