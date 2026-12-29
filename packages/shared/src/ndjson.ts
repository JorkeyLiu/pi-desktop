/** The readable-stream surface needed by the stdio transport (no Node imports). */
interface NdjsonInput {
  setEncoding(encoding: "utf8"): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  off(event: "data", listener: (chunk: string) => void): unknown;
  off(event: "end" | "close", listener: () => void): unknown;
}

/**
 * Read LF-delimited JSON text, accepting CRLF and a final unterminated frame.
 * Unlike readline, Unicode line/paragraph separators are ordinary payload.
 * The input owns UTF-8 decoding, including characters split across byte chunks.
 */
export type NdjsonLineReader = { close: () => void };

export function readNdjsonLines(
  input: NdjsonInput,
  onLine: (line: string) => void,
): NdjsonLineReader {
  let closed = false;
  let fragments: string[] = [];
  const close = () => {
    if (closed) return;
    closed = true;
    fragments = [];
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", close);
  };
  const emit = (tail: string) => {
    fragments.push(tail);
    const line = fragments.join("");
    fragments = [];
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const onData = (chunk: string) => {
    let start = 0;
    while (!closed) {
      const end = chunk.indexOf("\n", start);
      if (end === -1) {
        if (start < chunk.length) fragments.push(chunk.slice(start));
        return;
      }
      emit(chunk.slice(start, end));
      start = end + 1;
    }
  };
  const onEnd = () => {
    try {
      if (!closed && fragments.length > 0) emit("");
    } finally {
      close();
    }
  };
  input.setEncoding("utf8");
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", close);
  return { close };
}

/**
 * Object paths (from the frame root) whose array values are extracted
 * element-by-element by {@link readNdjsonValues}: `result.session.*` is the
 * `session.get` reply shape, `result.*` the `session.getCompactionSource`
 * snapshot shape. `"*"` matches any single array index — the checkpoint
 * elements of `compactions`, whose `retainedTail` arrays are extracted too.
 * The `session.get` set mirrors the arrays the sidecar frame writer
 * streams per entry (`messages`, `compactions` with nested `retainedTail`,
 * `historyContext`, `historyRuns`, `planHistory`), so a large history
 * reply is never retained whole in either direction.
 */
export const NDJSON_HISTORY_ARRAY_PATHS: readonly (readonly string[])[] = [
  ["result", "session", "messages"],
  ["result", "session", "compactions"],
  ["result", "session", "compaction", "retainedTail"],
  ["result", "session", "compactions", "*", "retainedTail"],
  ["result", "session", "historyContext"],
  ["result", "session", "historyRuns"],
  ["result", "session", "planHistory"],
  ["result", "messages"],
  ["result", "compactions"],
  ["result", "compactions", "*", "retainedTail"],
];

export type NdjsonValuesOptions = {
  /** Array paths to extract element-by-element. Defaults to the history paths above. */
  arrayPaths?: readonly (readonly string[])[];
  /**
   * Frames up to this many UTF-8 bytes are dispatched from one native
   * `JSON.parse` of the joined line. Larger frames go through the streaming
   * span scanner below. Defaults to 1 MiB; 0 forces streaming for every frame.
   */
  smallFrameByteLimit?: number;
};

export type NdjsonValuesHandlers = {
  onValue: (value: unknown) => void;
  /** A malformed frame was dropped whole; `byteLength` is its UTF-8 length. */
  onInvalid: (byteLength: number) => void;
};

type PathSegment = string | number;

/** One textual occurrence of a target array, in document order within its capture. */
type ArrayOccurrence = {
  /** Address of the array value relative to its capture's root value. */
  relAddr: PathSegment[];
  /** Address from the frame root (element captures are based at their element). */
  absPath: PathSegment[];
  values: unknown[];
};

/**
 * One native-parse unit: the frame root remainder, or one extracted array
 * element. Characters are routed to the innermost capture, so an element's
 * text is only ever held (and parsed) on its own. In the parent capture an
 * extracted element is replaced by the constant placeholder `0` at its exact
 * position; the original commas/brackets around it are preserved, so the
 * remainder still shows malformed array syntax to `JSON.parse`. No
 * correctness depends on the placeholder token — occurrences are stitched
 * back by structural address (see `applyOccurrences`), never by searching
 * the text.
 */
type Capture = {
  frags: string[];
  occurrences: ArrayOccurrence[];
  absBase: PathSegment[];
  isRoot: boolean;
  rootStarted: boolean;
  parentOccurrence: ArrayOccurrence | null;
  parentArray: ArrFrame | null;
};

type Frame = ObjFrame | ArrFrame;
type ObjFrame = {
  kind: "obj";
  cap: Capture;
  seg: PathSegment | null;
  isCaptureRoot: boolean;
  expectKey: boolean;
  keyRaw: string[] | null;
  curKey: string | null;
};
type ArrFrame = {
  kind: "arr";
  cap: Capture;
  seg: PathSegment | null;
  isCaptureRoot: boolean;
  extract: boolean;
  occ: ArrayOccurrence | null;
  nextIndex: number;
  elemStarted: boolean;
  elemOpen: boolean;
};

const FRAG_COMPACT_AT = 8192;
const MISSING: unique symbol = Symbol("ndjson.absent");

/** Per-character `String.prototype.trim` emptiness (TAB/VT/FF/SP/CR, NBSP, BOM, Zs, U+2028/29…). */
function isTrimWhitespace(code: number, ch: string): boolean {
  return (
    code === 0x09 || code === 0x0b || code === 0x0c || code === 0x20 || code === 0x0d ||
    (code >= 0x80 && ch.trim() === "")
  );
}

function appendFrag(cap: Capture, text: string) {
  cap.frags.push(text);
  if (cap.frags.length >= FRAG_COMPACT_AT) cap.frags = [cap.frags.join("")];
}

function descend(node: unknown, seg: PathSegment): unknown {
  if (node === null || typeof node !== "object") return MISSING;
  if (typeof seg === "number") {
    if (!Array.isArray(node) || seg < 0 || seg >= node.length) return MISSING;
    return node[seg];
  }
  const desc = Object.getOwnPropertyDescriptor(node, seg);
  if (!desc || !("value" in desc)) return MISSING;
  return desc.value;
}

/**
 * Stitch extracted element values into a natively parsed capture value.
 * Occurrences are grouped by structural address and only the last one per
 * address is applied — exactly JSON.parse's duplicate-key last-wins, so an
 * earlier extracted array under a later duplicate ancestor (or a later
 * duplicate key at the array itself) is discarded whole. An occurrence
 * whose address no longer navigates to an array of the recorded length was
 * superseded by a later duplicate and is likewise skipped.
 */
function applyOccurrences(rootValue: unknown, occurrences: ArrayOccurrence[]): unknown {
  if (occurrences.length === 0) return rootValue;
  const byAddr = new Map<string, ArrayOccurrence>();
  for (const occ of occurrences) byAddr.set(JSON.stringify(occ.relAddr), occ);
  let result = rootValue;
  for (const occ of byAddr.values()) {
    if (occ.relAddr.length === 0) {
      result = occ.values;
      continue;
    }
    let node: unknown = result;
    let ok = true;
    for (let i = 0; i < occ.relAddr.length - 1; i++) {
      node = descend(node, occ.relAddr[i]!);
      if (node === MISSING) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const target = descend(node, occ.relAddr[occ.relAddr.length - 1]!);
    if (!Array.isArray(target) || target.length !== occ.values.length) continue;
    for (let i = 0; i < occ.values.length; i++) target[i] = occ.values[i];
  }
  return result;
}

/**
 * Permissive span scanner for one frame. It tracks only what span routing
 * needs: string state (quote/backslash, so delimiters inside strings are
 * inert), container nesting, and object keys on ancestor paths. It performs
 * NO grammar validation — numbers, literals, escapes and punctuation are
 * passed through untouched, and native `JSON.parse` is the sole validator:
 * once per extracted element span, and once for the compact remainder
 * (extracted elements replaced by `0`, original delimiters preserved, so
 * malformed array syntax still fails the remainder parse). The scanner
 * flags only structural impossibilities span routing itself cannot survive
 * (mismatched closer, trailing content after the root value, unterminated
 * string/container at end of line); `JSON.parse` would reject those too.
 */
class SpanScanner {
  invalid = false;
  /** True while every character fed so far is Unicode whitespace (`trim()`-empty). */
  onlyWhitespace = true;
  private captures: Capture[] = [];
  private frames: Frame[] = [];
  private readonly patterns: readonly (readonly string[])[];
  private readonly rootCapture: Capture;
  private inString = false;
  private escaped = false;
  private stringIsKey = false;
  private rootDone = false;
  private leadingPoisonKept = false;

  constructor(patterns: readonly (readonly string[])[]) {
    this.patterns = patterns;
    this.rootCapture = {
      frags: [],
      occurrences: [],
      absBase: [],
      isRoot: true,
      rootStarted: false,
      parentOccurrence: null,
      parentArray: null,
    };
    this.captures.push(this.rootCapture);
  }

  get rootOccurrences(): ArrayOccurrence[] {
    return this.rootCapture.occurrences;
  }

  get rootText(): string {
    return this.rootCapture.frags.join("");
  }

  private topCapture(): Capture {
    return this.captures[this.captures.length - 1]!;
  }

  private topFrame(): Frame | undefined {
    return this.frames[this.frames.length - 1];
  }

  /** Address of a value about to start, relative to its capture's root value. */
  private pathWithin(parent: Frame | null, seg: PathSegment | null): PathSegment[] {
    const segs: PathSegment[] = [];
    let frame: Frame | null = parent;
    while (frame && !frame.isCaptureRoot) {
      if (frame.seg !== null) segs.unshift(frame.seg);
      frame = this.parentFrameOf(frame);
    }
    if (seg !== null) segs.push(seg);
    return segs;
  }

  private parentFrameOf(frame: Frame): Frame | null {
    const i = this.frames.indexOf(frame);
    return i > 0 ? this.frames[i - 1]! : null;
  }

  private matchesAnyTarget(absPath: PathSegment[]): boolean {
    for (const pattern of this.patterns) {
      if (pattern.length !== absPath.length) continue;
      let match = true;
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] !== "*" && pattern[i] !== absPath[i]) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
    return false;
  }

  feed(text: string) {
    let i = 0;
    const len = text.length;
    while (i < len && !this.invalid) {
      if (this.inString && !this.escaped) {
        // Fast run: ordinary string content up to the next quote/backslash.
        let j = i;
        while (j < len) {
          const code = text.charCodeAt(j);
          if (code === 0x22 || code === 0x5c) break;
          j++;
        }
        if (j > i) {
          const run = text.slice(i, j);
          appendFrag(this.topCapture(), run);
          if (this.stringIsKey) (this.topFrame() as ObjFrame).keyRaw!.push(run);
          i = j;
          continue;
        }
      }
      const code = text.charCodeAt(i);
      i++;
      this.feedChar(code, String.fromCharCode(code));
    }
  }

  /** Structural balance is checkable only once the whole line has been fed. */
  endOfLine() {
    if (this.inString || this.frames.length > 0 || this.captures.length !== 1) {
      this.invalid = true;
    }
  }

  private feedChar(code: number, ch: string) {
    if (this.inString) {
      appendFrag(this.topCapture(), ch);
      if (this.stringIsKey) (this.topFrame() as ObjFrame).keyRaw!.push(ch);
      if (this.escaped) {
        this.escaped = false;
      } else if (code === 0x5c) {
        this.escaped = true;
      } else if (code === 0x22) {
        this.inString = false;
        if (this.stringIsKey) {
          this.stringIsKey = false;
          (this.topFrame() as ObjFrame).expectKey = false;
        }
      }
      return;
    }
    if (this.rootDone) {
      if (isTrimWhitespace(code, ch)) {
        appendFrag(this.rootCapture, ch);
        return;
      }
      this.invalid = true;
      return;
    }
    const isWs = isTrimWhitespace(code, ch);
    if (isWs) {
      if (!this.onlyWhitespace) {
        appendFrag(this.topCapture(), ch);
      } else if (code !== 0x20 && code !== 0x09 && code !== 0x0d) {
        // Trim-whitespace that JSON does not allow (VT/FF/NBSP/U+2028…):
        // keep ONE in the remainder so JSON.parse still rejects a line
        // like `\v123`, without retaining a huge blank line. A fully
        // blank line is discarded at endOfLine before any parse.
        if (!this.leadingPoisonKept) {
          this.leadingPoisonKept = true;
          appendFrag(this.topCapture(), ch);
        }
      }
      // Leading JSON whitespace (space/tab/CR) is dropped, not retained:
      // the remainder loses only whitespace JSON.parse does not need.
      return;
    }
    this.onlyWhitespace = false;
    const frame = this.topFrame();
    switch (code) {
      case 0x22: // "
        this.startValue(frame);
        this.markRootStarted();
        this.inString = true;
        this.escaped = false;
        this.stringIsKey =
          frame !== undefined && frame.kind === "obj" && frame.expectKey;
        if (this.stringIsKey) (frame as ObjFrame).keyRaw = ['"'];
        appendFrag(this.topCapture(), ch);
        return;
      case 0x7b: // {
        this.startValue(frame);
        appendFrag(this.topCapture(), ch);
        this.frames.push({
          kind: "obj",
          cap: this.topCapture(),
          seg: this.segForValue(frame),
          isCaptureRoot: this.consumeRootStarted(),
          expectKey: true,
          keyRaw: null,
          curKey: null,
        });
        return;
      case 0x5b: { // [
        this.startValue(frame);
        const cap = this.topCapture();
        const seg = this.segForValue(frame);
        const relAddr = this.pathWithin(frame ?? null, seg);
        const absPath = cap.absBase.concat(relAddr);
        const extract = this.matchesAnyTarget(absPath);
        appendFrag(cap, ch);
        let occ: ArrayOccurrence | null = null;
        if (extract) {
          occ = { relAddr, absPath, values: [] };
          cap.occurrences.push(occ);
        }
        this.frames.push({
          kind: "arr",
          cap,
          seg,
          isCaptureRoot: this.consumeRootStarted(),
          extract,
          occ,
          nextIndex: 0,
          elemStarted: false,
          elemOpen: false,
        });
        return;
      }
      case 0x5d: // ]
        if (frame?.kind !== "arr") {
          this.invalid = true;
          return;
        }
        if (frame.extract) this.closeElement(frame);
        appendFrag(frame.cap, ch);
        this.popFrame(frame);
        return;
      case 0x7d: // }
        if (frame?.kind !== "obj") {
          this.invalid = true;
          return;
        }
        appendFrag(frame.cap, ch);
        this.popFrame(frame);
        return;
      case 0x2c: { // ,
        if (frame?.kind === "arr" && frame.extract) this.closeElement(frame);
        appendFrag(this.topCapture(), ch);
        if (frame?.kind === "arr") {
          // An extracted element already advanced nextIndex when it was
          // finalized above (or by its container's popFrame); advancing
          // again here would skip an index for later elements.
          if (!frame.extract) frame.nextIndex++;
          frame.elemStarted = false;
        } else if (frame?.kind === "obj") {
          frame.expectKey = true;
          frame.curKey = null;
          frame.keyRaw = null;
        }
        return;
      }
      case 0x3a: // :
        appendFrag(this.topCapture(), ch);
        if (frame?.kind === "obj" && frame.keyRaw !== null) {
          try {
            frame.curKey = JSON.parse(frame.keyRaw.join("")) as string;
          } catch {
            this.invalid = true;
            return;
          }
          frame.keyRaw = null;
        }
        return;
      default:
        // Scalar content (or garbage): span routing only. JSON.parse judges.
        this.startValue(frame);
        this.markRootStarted();
        appendFrag(this.topCapture(), ch);
        return;
    }
  }

  /** Segment identifying the value about to start within its parent container. */
  private segForValue(frame: Frame | undefined): PathSegment | null {
    if (!frame) return null;
    if (frame.kind === "obj") return frame.curKey ?? "";
    return frame.nextIndex;
  }

  private markRootStarted() {
    this.topCapture().rootStarted = true;
  }

  /** Returns whether the just-started capture root value belongs to this frame. */
  private consumeRootStarted(): boolean {
    const cap = this.topCapture();
    const was = !cap.rootStarted;
    cap.rootStarted = true;
    return was;
  }

  private popFrame(frame: Frame) {
    this.frames.pop();
    if (frame.isCaptureRoot && !frame.cap.isRoot) {
      this.finalizeElement();
    }
    if (this.frames.length === 0 && frame.cap.isRoot) {
      // Root container closed; only whitespace may follow (checked in feedChar).
      this.rootDone = true;
    }
  }

  /** Note that a value is starting in `frame`: open an element capture if extracting. */
  private startValue(frame: Frame | undefined) {
    if (!frame) {
      this.rootCapture.rootStarted = true;
      return;
    }
    if (frame.kind === "arr") {
      if (frame.extract) {
        if (!frame.elemOpen) this.openElement(frame);
      } else {
        frame.elemStarted = true;
      }
    }
  }

  private openElement(arr: ArrFrame) {
    const index = arr.nextIndex;
    const cap: Capture = {
      frags: [],
      occurrences: [],
      absBase: arr.occ!.absPath.concat(index),
      isRoot: false,
      rootStarted: false,
      parentOccurrence: arr.occ,
      parentArray: arr,
    };
    this.captures.push(cap);
    arr.elemOpen = true;
    appendFrag(arr.cap, "0");
  }

  /** Native-parse the open element span (if any) and hand its value to the occurrence. */
  private closeElement(arr: ArrFrame) {
    if (!arr.elemOpen) return;
    this.finalizeElement();
  }

  private finalizeElement() {
    const cap = this.captures.pop()!;
    let value: unknown;
    try {
      value = JSON.parse(cap.frags.join(""));
    } catch {
      this.invalid = true;
      return;
    }
    value = applyOccurrences(value, cap.occurrences);
    cap.parentOccurrence!.values.push(value);
    const arr = cap.parentArray!;
    arr.elemOpen = false;
    arr.nextIndex++;
  }
}

/**
 * Streaming NDJSON reader that dispatches parsed values.
 *
 * Frames up to `smallFrameByteLimit` bytes are handed to one native
 * `JSON.parse` of the joined line. Larger frames never materialise as one
 * string: a permissive span scanner (strings/nesting/keys only — no grammar
 * validation) cuts complete element spans out of the known history arrays
 * ({@link NDJSON_HISTORY_ARRAY_PATHS} by default); each span is native-parsed
 * on its own and the compact remainder — extracted elements replaced by `0`
 * in place, original delimiters kept — is native-parsed once. Occurrences
 * are stitched back by structural address with JSON.parse last-wins
 * semantics, so duplicate keys/ancestors, escaped keys and `__proto__`
 * behave exactly as the single native parse would. Blank frames follow the
 * consumers' historical `trim()` rule on both paths (all Unicode
 * whitespace, however long the line). A frame native parsing rejects is
 * reported via `onInvalid` with its UTF-8 byte length and never dispatched.
 */
export function readNdjsonValues(
  input: NdjsonInput,
  options: NdjsonValuesOptions,
  handlers: NdjsonValuesHandlers,
): NdjsonLineReader {
  const patterns = options.arrayPaths ?? NDJSON_HISTORY_ARRAY_PATHS;
  const smallLimit = options.smallFrameByteLimit ?? 1024 * 1024;
  let closed = false;
  let scanner = new SpanScanner(patterns);
  let lineBytes = 0;
  let fedAny = false;
  let lastFedChar = "";
  let pendingHighSurrogate = false;
  let smallMode = true;
  let smallFrags: string[] = [];

  const countSegment = (text: string) => {
    let i = 0;
    if (pendingHighSurrogate && text.length > 0) {
      const first = text.charCodeAt(0);
      if (first >= 0xdc00 && first <= 0xdfff) {
        lineBytes += 4;
        i = 1;
      } else {
        lineBytes += 3;
      }
      pendingHighSurrogate = false;
    }
    for (; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) lineBytes += 1;
      else if (code < 0x800) lineBytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        if (i === text.length - 1) {
          pendingHighSurrogate = true;
        } else {
          const next = text.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            lineBytes += 4;
            i++;
          } else {
            lineBytes += 3;
          }
        }
      } else lineBytes += 3;
    }
    if (lineBytes > smallLimit && smallMode) {
      smallMode = false;
      smallFrags = [];
    }
  };

  const feedSegment = (text: string) => {
    if (text.length === 0) return;
    fedAny = true;
    lastFedChar = text[text.length - 1]!;
    countSegment(text);
    if (smallMode) smallFrags.push(text);
    if (!closed) scanner.feed(text);
  };

  const finishLine = () => {
    const wasSmall = smallMode;
    const joined = wasSmall ? smallFrags.join("") : null;
    if (pendingHighSurrogate) {
      lineBytes += 3;
      pendingHighSurrogate = false;
    }
    const byteLength = lineBytes - (lastFedChar === "\r" ? 1 : 0);
    const sawAny = fedAny;
    const lineScanner = scanner;
    scanner = new SpanScanner(patterns);
    lineBytes = 0;
    fedAny = false;
    lastFedChar = "";
    smallMode = true;
    smallFrags = [];
    if (!sawAny) return;
    if (wasSmall && joined !== null) {
      if (!joined.trim()) return;
      try {
        handlers.onValue(JSON.parse(joined));
      } catch {
        handlers.onInvalid(byteLength);
      }
      return;
    }
    lineScanner.endOfLine();
    if (lineScanner.onlyWhitespace && !lineScanner.invalid) return;
    if (lineScanner.invalid) {
      handlers.onInvalid(byteLength);
      return;
    }
    try {
      const value = applyOccurrences(
        JSON.parse(lineScanner.rootText),
        lineScanner.rootOccurrences,
      );
      handlers.onValue(value);
    } catch {
      handlers.onInvalid(byteLength);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    scanner = new SpanScanner(patterns);
    smallFrags = [];
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", close);
  };
  const onData = (chunk: string) => {
    let start = 0;
    while (!closed) {
      const end = chunk.indexOf("\n", start);
      if (end === -1) {
        feedSegment(chunk.slice(start));
        return;
      }
      feedSegment(chunk.slice(start, end));
      if (!closed) finishLine();
      start = end + 1;
    }
  };
  const onEnd = () => {
    try {
      if (!closed && fedAny) finishLine();
    } finally {
      close();
    }
  };
  input.setEncoding("utf8");
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", close);
  return { close };
}
