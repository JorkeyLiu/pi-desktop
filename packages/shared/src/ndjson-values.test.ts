import { describe, expect, it } from "vitest";
import {
  NDJSON_HISTORY_ARRAY_PATHS,
  readNdjsonValues,
  type NdjsonValuesOptions,
} from "./ndjson.js";

type DataListener = (chunk: string) => void;
type SignalListener = () => void;

class FakeNdjsonInput {
  encoding: "utf8" | undefined;
  private data: DataListener[] = [];
  private end: SignalListener[] = [];
  private close: SignalListener[] = [];

  setEncoding(encoding: "utf8") {
    this.encoding = encoding;
    return this;
  }

  on(event: "data", listener: DataListener): this;
  on(event: "end" | "close", listener: SignalListener): this;
  on(event: string, listener: DataListener | SignalListener) {
    if (event === "data") this.data.push(listener as DataListener);
    else if (event === "end") this.end.push(listener as SignalListener);
    else if (event === "close") this.close.push(listener as SignalListener);
    return this;
  }

  off(event: "data", listener: DataListener): this;
  off(event: "end" | "close", listener: SignalListener): this;
  off(event: string, listener: DataListener | SignalListener) {
    if (event === "data") this.data = this.data.filter((item) => item !== listener);
    else if (event === "end") this.end = this.end.filter((item) => item !== listener);
    else if (event === "close") this.close = this.close.filter((item) => item !== listener);
    return this;
  }

  write(chunk: string) {
    for (const listener of this.data.slice()) listener(chunk);
  }

  finish(chunk?: string) {
    if (chunk) this.write(chunk);
    for (const listener of this.end.slice()) listener();
  }

  destroy() {
    for (const listener of this.close.slice()) listener();
  }

  listenerCount(event: "data" | "end" | "close") {
    return this[event].length;
  }
}

function collect(
  chunks: readonly string[],
  options: NdjsonValuesOptions = {},
  finishWithEnd = true,
) {
  const input = new FakeNdjsonInput();
  const values: unknown[] = [];
  const invalid: number[] = [];
  const reader = readNdjsonValues(
    input,
    { arrayPaths: NDJSON_HISTORY_ARRAY_PATHS, ...options },
    {
      onValue: (value) => values.push(value),
      onInvalid: (byteLength) => invalid.push(byteLength),
    },
  );
  for (const chunk of chunks) input.write(chunk);
  if (finishWithEnd) input.finish();
  return { input, reader, values, invalid };
}

function chunked(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

/** Force the streaming path for every frame, however small. */
const LARGE = { smallFrameByteLimit: 0 } as const;
/** Force the joined native-parse fast path for every frame in reach. */
const SMALL = { smallFrameByteLimit: 1024 * 1024 } as const;

const sessionGetFrame =
  '{"jsonrpc":"2.0","id":"rpc-1","result":{"session":{"id":"s1",' +
  '"messages":[{"id":"m1","role":"user","content":"hi \\"there\\" }],{"},{"id":"m2","role":"assistant","content":[{"type":"text","text":"0"}],"n":0}],' +
  '"compactions":[{"id":"c1","retainedTail":[{"id":"t1","role":"user","content":"tail"}]}],' +
  '"compaction":{"id":"c1","retainedTail":[{"id":"t2","role":"user","content":"live tail"}]},' +
  '"title":"T"}}}';

describe("readNdjsonValues small-frame fast path", () => {
  it("dispatches the native parse of a small frame in odd-sized chunks", () => {
    const { values, invalid } = collect(chunked(sessionGetFrame + "\n", 3), SMALL);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(sessionGetFrame)]);
  });

  it("dispatches non-object roots natively even when streaming is forced", () => {
    for (const frame of ["123", '"str"', "[1,{\"a\":2}]", "null", "true", '{"a":1}']) {
      const { values, invalid } = collect([frame + "\n"], LARGE);
      expect(invalid).toEqual([]);
      expect(values).toEqual([JSON.parse(frame)]);
    }
  });
});

describe("readNdjsonValues streaming history arrays", () => {
  it("extracts result.session.messages/compactions/compaction.retainedTail", () => {
    const { values, invalid } = collect(chunked(sessionGetFrame + "\n", 5), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(sessionGetFrame)]);
    const value = values[0] as any;
    expect(Object.keys(value.result.session)).toEqual([
      "id",
      "messages",
      "compactions",
      "compaction",
      "title",
    ]);
    expect(value.result.session.messages[1].content).toEqual([{ type: "text", text: "0" }]);
  });

  it("extracts result.messages/result.compactions and nested retainedTail (getCompactionSource)", () => {
    const frame =
      '{"id":"x","result":{"messages":[{"id":"m1","role":"user","content":"a"}],"source":{"throughMessageId":"m1"},' +
      '"compactions":[{"id":"c1","retainedTail":[{"id":"t1","content":"b"},null,0,"0"]}]}}';
    const { values, invalid } = collect(chunked(frame + "\n", 2), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
  });
  it("addresses nested retainedTail under every compactions index", () => {
    const frame = JSON.stringify({
      id: "1",
      result: {
        session: {
          messages: [0, { id: "m1" }, "s", [1, 2], null, { id: "m2" }],
          compactions: [
            { id: "c0", retainedTail: [0, { id: "a0" }, [1], "x"] },
            { id: "c1", retainedTail: [{ id: "b0" }, 2, null, { id: "b1" }] },
            { id: "c2", retainedTail: [[3], { id: "d0" }] },
          ],
        },
      },
    });
    const { values, invalid } = collect(chunked(frame + "\n", 3), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
  });
  it("extracts result.session.historyContext/historyRuns/planHistory in a >1MiB frame", () => {
    // Contract: the sidecar frame writer streams these session arrays
    // per entry, so the receiver must extract them too — otherwise a
    // large session.get frame retains them whole in the remainder.
    for (const key of ["historyContext", "historyRuns", "planHistory"]) {
      expect(NDJSON_HISTORY_ARRAY_PATHS).toContainEqual(["result", "session", key]);
    }
    const big = (tag: string) =>
      Array.from({ length: 60 }, (_, i) => ({ id: `${tag}${i}`, content: tag.repeat(9_000) }));
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id: "rpc-big",
      result: {
        session: {
          id: "s1",
          historyRuns: Array.from({ length: 200 }, (_, i) => ({
            callId: `call-${i}`,
            taskMessageId: `ctx${i}`,
            taskIndex: i,
          })),
          planHistory: Array.from({ length: 20 }, (_, i) => ({
            id: `p${i}`,
            text: "z".repeat(9_000),
          })),
          messages: big("m"),
          historyContext: big("h"),
          compactions: [
            { id: "c1", retainedTail: [{ id: "t1", content: "r".repeat(9_000) }] },
          ],
          compaction: { id: "c1", retainedTail: [{ id: "t2" }] },
          historyScope: { kind: "delegation", id: "d1" },
          title: "T",
        },
      },
    });
    expect(Buffer.byteLength(frame, "utf8")).toBeGreaterThan(1024 * 1024);
    const { values, invalid } = collect(chunked(frame + "\n", 8192));
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
  });

  it("does not assume field order anywhere", () => {
    const frame =
      '{"result":{"session":{"compaction":{"retainedTail":[{"id":"t"}]},"title":"T",' +
      '"compactions":[{"id":"c1","retainedTail":[{"id":"u"}]}],' +
      '"messages":[{"id":"m1"}]}},"id":"late","jsonrpc":"2.0"}';
    const { values, invalid } = collect(chunked(frame + "\n", 7), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
    const value = values[0] as any;
    expect(Object.keys(value.result.session)).toEqual([
      "compaction",
      "title",
      "compactions",
      "messages",
    ]);
  });

  it("keeps native last-wins for duplicate ancestors and duplicate array keys", () => {
    const cases = [
      // Later result replaces the earlier one wholesale.
      '{"id":"1","result":{"session":{"messages":[{"id":"old"}]}},"result":{"session":{"messages":[{"id":"new"}]}}}',
      // Later plain result overwrites an earlier structured one.
      '{"id":"1","result":{"session":{"messages":[{"id":"old"}]}},"result":5}',
      // Earlier plain result, later structured one.
      '{"id":"1","result":5,"result":{"session":{"messages":[{"id":"new"}]}}}',
      // Duplicate messages key inside one session object.
      '{"id":"1","result":{"session":{"messages":[{"id":"old"}],"messages":[{"id":"new"}]}}}',
      // Duplicate session key.
      '{"id":"1","result":{"session":{"messages":[{"id":"old"}]},"session":{"messages":[{"id":"new"}]}}}',
      // Duplicate top-level id.
      '{"id":"a","id":"b","result":{"session":{"messages":[{"id":"m"}]}}}',
      // Duplicate retainedTail inside a compaction element.
      '{"id":"1","result":{"session":{"compaction":{"retainedTail":[{"id":"old"}],"retainedTail":[{"id":"new"}]}}}}',
    ];
    for (const frame of cases) {
      const { values, invalid } = collect(chunked(frame + "\n", 4), LARGE);
      expect(invalid, frame).toEqual([]);
      expect(values, frame).toEqual([JSON.parse(frame)]);
    }
  });

  it("decodes escaped keys on ancestor paths exactly like JSON.parse", () => {
    const frame =
      '{"id":"1","resul\\u0074":{"sessio\\u006e":{"mess\\u0061ges":[{"id":"m"}],' +
      '"compaction":{"retained\\u0054ail":[{"id":"t"}]}}}}';
    const { values, invalid } = collect(chunked(frame + "\n", 3), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
  });

  it("preserves __proto__ as native own data, on paths and inside elements", () => {
    const frame =
      '{"__proto__":{"polluted":"top"},"id":"1","result":{"session":{' +
      '"messages":[{"id":"m1","__proto__":[{"x":1}],"nested":{"__proto__":"v"}}],' +
      '"compaction":{"retainedTail":[{"id":"t"}]}}}}';
    const { values, invalid } = collect(chunked(frame + "\n", 3), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
    const value = values[0] as any;
    expect(Object.prototype.hasOwnProperty.call(value, "__proto__")).toBe(true);
    expect(({} as any).polluted).toBeUndefined();
    expect(value.result.session.messages[0].__proto__).toEqual([{ x: 1 }]);
    expect(Object.getPrototypeOf(value.result.session.messages[0])).toBe(Object.prototype);
  });

  it("handles bait strings containing brackets, escapes, placeholders and fake paths", () => {
    const frame =
      '{"id":"1","result":{"session":{"messages":[' +
      '{"id":"m1","content":"{\\"result\\":{\\"session\\":{\\"messages\\":[]}}],},\\\\"},' +
      '{"id":"m2","content":"0,0,\\u0000\\u001f"},0,"0",null,true,[[[{"deep":"]"}]]]' +
      "]}}}";
    const { values, invalid } = collect(chunked(frame + "\n", 1), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
  });

  it("handles arbitrarily nested element values and empty containers", () => {
    let deep: unknown = { leaf: [1, 2, { x: "y" }] };
    for (let i = 0; i < 120; i++) deep = [deep];
    const frame = JSON.stringify({
      id: "d",
      result: { session: { messages: [deep, {}, [], "", 0, false, null] } },
    });
    const { values, invalid } = collect(chunked(frame + "\n", 13), LARGE);
    expect(invalid).toEqual([]);
    expect(values).toEqual([JSON.parse(frame)]);
  });

  it("leaves non-array values at history paths untouched", () => {
    const frames = [
      '{"id":"1","result":{"session":{"messages":{"not":"array"},"compactions":null}}}',
      '{"id":"1","result":{"session":{"messages":42,"compaction":{"retainedTail":"no"}}}}',
      '{"id":"1","result":{"messages":null,"compactions":{"x":1}}}',
    ];
    for (const frame of frames) {
      const { values, invalid } = collect([frame + "\n"], LARGE);
      expect(invalid, frame).toEqual([]);
      expect(values, frame).toEqual([JSON.parse(frame)]);
    }
  });

  it("survives splits inside escapes, \\uXXXX sequences and surrogate pairs", () => {
    const frame =
      '{"id":"1","result":{"session":{"messages":[{"id":"m","content":"a\\nb\\uD83D\\uDE42\\u4e2d\\u6587🙂e"}]}}}';
    for (const size of [1, 2, 3, 5, 8]) {
      const { values, invalid } = collect(chunked(frame + "\n", size), LARGE);
      expect(invalid, `chunk size ${size}`).toEqual([]);
      expect(values, `chunk size ${size}`).toEqual([JSON.parse(frame)]);
    }
  });
});

describe("readNdjsonValues framing and recovery", () => {
  it("accepts LF, CRLF, blank lines and an unterminated EOF tail", () => {
    const input = new FakeNdjsonInput();
    const values: unknown[] = [];
    const invalid: number[] = [];
    readNdjsonValues(input, { arrayPaths: NDJSON_HISTORY_ARRAY_PATHS, ...LARGE }, {
      onValue: (v) => values.push(v),
      onInvalid: (n) => invalid.push(n),
    });
    input.write('\n{"id":1}\r');
    input.write('\n\n {"id":2} \r\n  \n{"id":');
    input.finish("3}");
    expect(invalid).toEqual([]);
    expect(values).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("reports invalid frames by UTF-8 byte length and keeps going", () => {
    const bad = '{"id":"1","result":{"session":{"messages":[{"id":"中文🙂","content":}]}}}';
    const good = '{"id":"2","result":{"session":{"messages":[{"id":"ok"}]}}}';
    const { values, invalid } = collect(chunked(bad + "\n" + good + "\n", 3), LARGE);
    expect(invalid).toEqual([Buffer.byteLength(bad, "utf8")]);
    expect(values).toEqual([JSON.parse(good)]);
  });

  it("never dispatches partial or malformed large frames", () => {
    const badFrames = [
      // Trailing comma in the extracted array.
      '{"id":"1","result":{"session":{"messages":[{"id":"m"},]}}}',
      // Truncated extracted element.
      '{"id":"1","result":{"session":{"messages":[{"id":"m"}',
      // Mismatched bracket closing the extracted array.
      '{"id":"1","result":{"session":{"messages":[{"id":"m"}]}}',
      // Garbage scalar inside an extracted element.
      '{"id":"1","result":{"session":{"messages":[{"id":tru}]}}}',
      // Extra token after the root value.
      '{"id":"1","result":{"session":{"messages":[]}}} extra',
      // Missing colon.
      '{"id" "1","result":{"session":{"messages":[]}}}',
      // Unescaped control character inside a string.
      '{"id":"1","result":{"session":{"messages":[{"id":"a\tb"}]}}}',
      // Not JSON at all, over the small limit.
      "this is not json, it is just a long malformed line",
      // Single-quoted strings.
      "{'id':'1','result':{'session':{'messages':[]}}}",
      // Leading zero number in an element.
      '{"id":"1","result":{"session":{"messages":[{"n":01}]}}}',
    ];
    const good = '{"id":"after","result":{"session":{"messages":[{"id":"ok"}]}}}';
    for (const bad of badFrames) {
      const { values, invalid } = collect([bad + "\n" + good + "\n"], LARGE);
      expect(invalid, bad).toEqual([Buffer.byteLength(bad, "utf8")]);
      expect(values, bad).toEqual([JSON.parse(good)]);
    }
  });

  it("reports a malformed EOF tail instead of dispatching it", () => {
    const bad = '{"id":"1","result":{"session":{"messages":[{"id":';
    const { values, invalid } = collect([bad], LARGE);
    expect(values).toEqual([]);
    expect(invalid).toEqual([Buffer.byteLength(bad, "utf8")]);
  });

  it("stops dispatching after close() called from onValue and detaches listeners", () => {
    const input = new FakeNdjsonInput();
    const values: unknown[] = [];
    const reader = readNdjsonValues(input, { arrayPaths: NDJSON_HISTORY_ARRAY_PATHS }, {
      onValue: (v) => {
        values.push(v);
        reader.close();
      },
      onInvalid: () => {},
    });
    input.write('{"id":1}\n{"id":2}\n');
    input.write('{"id":3}\n');
    expect(values).toEqual([{ id: 1 }]);
    for (const event of ["data", "end", "close"] as const) {
      expect(input.listenerCount(event)).toBe(0);
    }
  });

  it("discards a partial frame on destroy without dispatch or invalid report", () => {
    const input = new FakeNdjsonInput();
    const values: unknown[] = [];
    const invalid: number[] = [];
    readNdjsonValues(input, { arrayPaths: NDJSON_HISTORY_ARRAY_PATHS, ...LARGE }, {
      onValue: (v) => values.push(v),
      onInvalid: (n) => invalid.push(n),
    });
    input.write('{"id":"1","result":{"session":{"messages":[{"id":"m"}]}');
    input.destroy();
    expect(values).toEqual([]);
    expect(invalid).toEqual([]);
  });
});

describe("readNdjsonValues differential sweep", () => {
  // Deterministic LCG so the sweep is reproducible.
  let seed = 0x2f6e2b1;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pick = <T,>(items: readonly T[]) => items[Math.floor(rand() * items.length)]!;

  const trickyStrings = [
    "",
    "plain",
    "0",
    "}]},[{\\",
    "中文🙂\u2028\u2029",
    '{"result":{"session":{"messages":[]}}}',
    "a\tb\nc\rd",
    "\\u0000",
  ];

  function randomValue(depth: number): unknown {
    const roll = rand();
    if (depth <= 0 || roll < 0.35) {
      return pick([null, true, false, 0, -1, 3.25, 1e10, "", pick(trickyStrings)] as const);
    }
    if (roll < 0.65) {
      return Array.from({ length: Math.floor(rand() * 4) }, () => randomValue(depth - 1));
    }
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < Math.floor(rand() * 4); i++) {
      obj[pick(["id", "role", "content", "nested", "messages", "__proto__", "retainedTail"])] =
        randomValue(depth - 1);
    }
    return obj;
  }

  it("matches JSON.parse across generated session frames, orders, limits and chunkings", () => {
    for (let iter = 0; iter < 60; iter++) {
      const messages = Array.from({ length: Math.floor(rand() * 4) }, () => randomValue(3));
      const compaction = { retainedTail: Array.from({ length: Math.floor(rand() * 3) }, () => randomValue(2)) };
      const compactions = Array.from({ length: Math.floor(rand() * 3) }, () => ({
        id: `c${iter}`,
        retainedTail: Array.from({ length: Math.floor(rand() * 3) }, () => randomValue(2)),
      }));
      const sessionEntries: [string, unknown][] = [
        ["messages", messages],
        ["compactions", compactions],
        ["compaction", compaction],
        ["id", "s"],
      ];
      // Shuffle session field order deterministically.
      for (let i = sessionEntries.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [sessionEntries[i], sessionEntries[j]] = [sessionEntries[j]!, sessionEntries[i]!];
      }
      const session = Object.fromEntries(sessionEntries);
      const frame =
        iter % 3 === 0
          ? JSON.stringify({ id: "r", result: { messages, compactions, source: null } })
          : JSON.stringify({ id: "r", result: { session } });
      const limit = pick([0, 8, 64, 4096, 1024 * 1024]);
      const size = 1 + Math.floor(rand() * 17);
      const { values, invalid } = collect(chunked(frame + "\n", size), {
        smallFrameByteLimit: limit,
      });
      expect(invalid, `iter ${iter}`).toEqual([]);
      expect(values, `iter ${iter}`).toEqual([JSON.parse(frame)]);
    }
  });
});

describe("readNdjsonValues blank-frame semantics match trim()", () => {
  // Old consumers skipped `!line.trim()`; String.trim removes all Unicode
  // whitespace (NBSP, U+2028, BOM…), on BOTH the small and streaming paths.
  const blanks = ["\u00a0", "\u2028", "\ufeff", "\u2003", " \t\r\u000b\u000c"];

  it("skips Unicode-blank lines in the forced streaming path", () => {
    for (const blank of blanks) {
      const { values, invalid } = collect([blank + "\n", '{"id":1}\n'], LARGE);
      expect(invalid, JSON.stringify(blank)).toEqual([]);
      expect(values, JSON.stringify(blank)).toEqual([{ id: 1 }]);
    }
  });

  it("skips Unicode-blank lines in the default small-frame path", () => {
    for (const blank of blanks) {
      const { values, invalid } = collect([blank + "\n", '{"id":1}\n']);
      expect(invalid, JSON.stringify(blank)).toEqual([]);
      expect(values, JSON.stringify(blank)).toEqual([{ id: 1 }]);
    }
  });

  it("skips a huge Unicode-whitespace line over the small-frame limit", () => {
    const blank = "\u00a0".repeat(600_000) + "\u2028".repeat(600_000);
    const { values, invalid } = collect([blank + "\n", '{"id":2}\n'], SMALL);
    expect(invalid).toEqual([]);
    expect(values).toEqual([{ id: 2 }]);
  });

  it("still reports Unicode whitespace around garbage as invalid, not blank", () => {
    const frame = "\u00a0{oops}\u00a0";
    const { values, invalid } = collect([frame + "\n"], LARGE);
    expect(values).toEqual([]);
    expect(invalid).toEqual([Buffer.byteLength(frame, "utf8")]);
  });
});

describe("readNdjsonValues malformed delimiters are never sanitized", () => {
  // Span removal must keep original commas/brackets in the remainder so the
  // native parse still sees (and rejects) malformed array syntax.
  const badFrames = [
    // Missing comma between elements.
    '{"id":"1","result":{"session":{"messages":[{"id":"a"} {"id":"b"}]}}}',
    // Double comma.
    '{"id":"1","result":{"session":{"messages":[{"id":"a"},,{"id":"b"}]}}}',
    // Leading comma.
    '{"id":"1","result":{"session":{"messages":[,{"id":"a"}]}}}',
    // Missing comma inside a nested element array.
    '{"id":"1","result":{"session":{"messages":[{"content":[1 2]}]}}}',
    // Trailing comma.
    '{"id":"1","result":{"session":{"messages":[{"id":"a"},]}}}',
    // Garbage scalar tokens (sole validator: native parse).
    '{"id":"1","result":{"session":{"messages":[{"n":01}]}}}',
    '{"id":"1","result":{"session":{"messages":[{"n":tru}]}}}',
    '{"id":"1","result":{"session":{"messages":[{"n":1e}]}}}',
    // Bad escapes / hex (native parse rejects; scanner must not).
    '{"id":"1","result":{"session":{"messages":[{"s":"\\x"}]}}}',
    '{"id":"1","result":{"session":{"messages":[{"s":"\\u00g0"}]}}}',
    // Unescaped control char in a string.
    '{"id":"1","result":{"session":{"messages":[{"s":"a\tb"}]}}}',
    // Missing colon / comma in remainder objects.
    '{"id" "1","result":{"session":{"messages":[]}}}',
    '{"id":"1" "result":{"session":{"messages":[]}}}',
    // Extra token after root.
    '{"id":"1","result":{"session":{"messages":[]}}} trailing',
    // Truncated frame (EOF inside target array).
    '{"id":"1","result":{"session":{"messages":[{"id":"a"}',
  ];

  it("reports every malformed frame and dispatches only the following good one", () => {
    const good = '{"id":"after","result":{"session":{"messages":[{"id":"ok"}]}}}';
    for (const bad of badFrames) {
      const { values, invalid } = collect([bad + "\n" + good + "\n"], LARGE);
      expect(invalid, bad).toEqual([Buffer.byteLength(bad, "utf8")]);
      expect(values, bad).toEqual([JSON.parse(good)]);
    }
  });

  it("does not let a malformed earlier duplicate ancestor leak through", () => {
    const frame =
      '{"id":"1","result":{"session":{"messages":[{"id":"old"},]}},"result":{"session":{"messages":[{"id":"new"}]}}}';
    const { values, invalid } = collect([frame + "\n"], LARGE);
    expect(values).toEqual([]);
    expect(invalid).toEqual([Buffer.byteLength(frame, "utf8")]);
  });
});

describe("readNdjsonValues leading non-JSON whitespace is not sanitized", () => {
  // trim()-whitespace that JSON.parse rejects (VT/FF/NBSP/U+2028) before a
  // value must still reject on the streaming path; only fully blank lines skip.
  const cases = ["\u000b123", "\f23", "\u2028133", "\u00a0{\"a\":1}", "{\"a\":1}\u2003"];
  it("reports them invalid in the forced streaming path", () => {
    for (const frame of cases) {
      const { values, invalid } = collect([frame + "\n"], LARGE);
      expect(values, JSON.stringify(frame)).toEqual([]);
      expect(invalid, JSON.stringify(frame)).toEqual([Buffer.byteLength(frame, "utf8")]);
    }
  });
});
