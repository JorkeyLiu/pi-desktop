/**
 * Behavior of the serialized sidecar stdin writer behind
 * `rpc-lifecycle-contract.test.mjs`: the contract test pins that the frame
 * writer is the sole write site with destroyed/closed gates; these cases
 * drive the real writer against a fake sink and pin what those gates do —
 * frames never interleave or pile up behind a slow callback, a destroyed
 * or unwritable sink refuses the frame before any byte lands, close
 * settles in-flight and queued frames instead of dangling them, and a
 * mid-frame failure destroys the sink and reports once.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  SIDECAR_FRAME_WRITE_LIMIT_BYTES,
  SidecarFrameWriter,
} from "../../../packages/host-runtime/src/sidecar-frame-writer.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

class FakeSink {
  constructor({ holdCallbacks = false, failOnWrite = 0, destroyAfterWrite = 0 } = {}) {
    this.chunks = [];
    this.heldCallbacks = [];
    this.destroyCalls = [];
    this.destroyed = false;
    this.writable = true;
    this.holdCallbacks = holdCallbacks;
    this.failOnWrite = failOnWrite;
    this.destroyAfterWrite = destroyAfterWrite;
  }

  write(chunk, callback) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    this.chunks.push({ text, bytes: Buffer.byteLength(text, "utf8") });
    const writeNumber = this.chunks.length;
    const finish = () => {
      if (writeNumber === this.destroyAfterWrite) this.destroyed = true;
      if (writeNumber === this.failOnWrite) callback(new Error("sink write failed"));
      else callback();
    };
    if (this.holdCallbacks) this.heldCallbacks.push(finish);
    else finish();
    return true;
  }

  releaseHeld() {
    const held = this.heldCallbacks.splice(0);
    for (const finish of held) finish();
    return held.length;
  }

  destroy(error) {
    this.destroyed = true;
    this.destroyCalls.push(error ?? null);
    return this;
  }

  get text() {
    return this.chunks.map((chunk) => chunk.text).join("");
  }
}

function collectingWriter(sink) {
  const failures = [];
  const writer = new SidecarFrameWriter(sink, (error) => failures.push(error));
  return { writer, failures };
}

test("frames are serialized behind write callbacks and carry exactly one LF", async () => {
  const sink = new FakeSink({ holdCallbacks: true });
  const { writer, failures } = collectingWriter(sink);

  const first = writer.writeFrame("one\n");
  const second = writer.writeFrame("two");
  await tick();

  assert.deepEqual(
    sink.chunks.map((chunk) => chunk.text),
    ["one"],
    "the second frame must not start while the first write callback is held",
  );

  // Release one callback at a time until both frames drain.
  for (let guard = 0; guard < 20 && (sink.heldCallbacks.length > 0 || !writer.isClosed && sink.chunks.length < 4); guard += 1) {
    sink.releaseHeld();
    await tick();
  }
  await Promise.all([first, second]);

  assert.equal(sink.text, "one\ntwo\n");
  assert.deepEqual(failures, []);
});

test("a destroyed or unwritable sink refuses the frame before writing", async () => {
  for (const sabotage of [
    (sink) => {
      sink.destroyed = true;
    },
    (sink) => {
      sink.writable = false;
    },
  ]) {
    const sink = new FakeSink();
    sabotage(sink);
    const { writer, failures } = collectingWriter(sink);

    await assert.rejects(writer.writeFrame("frame"), /agent sidecar stdin is unavailable/);
    assert.deepEqual(sink.chunks, [], "no byte may land on a refused sink");
    assert.equal(failures.length, 1, "the refusal surfaces through onFailure once");
    assert.match(failures[0].message, /unavailable/);
    assert.ok(writer.isClosed);
  }
});

test("a sink destroyed mid-frame stops the frame and reports the failure", async () => {
  const sink = new FakeSink({ destroyAfterWrite: 1 });
  const { writer, failures } = collectingWriter(sink);

  await assert.rejects(writer.writeFrame(["a", "b"]), /unavailable/);
  assert.equal(sink.text, "a", "nothing is written after the sink dies");
  assert.equal(failures.length, 1);
  assert.ok(sink.destroyCalls.length >= 1, "the failure destroys the sink");
});

test("a write callback failure mid-frame destroys the sink and closes the writer", async () => {
  const sink = new FakeSink({ failOnWrite: 2 });
  const { writer, failures } = collectingWriter(sink);

  await assert.rejects(writer.writeFrame("ab"), /sink write failed/);
  assert.equal(sink.text, "ab\n", "the failing chunk was attempted, nothing beyond it");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].message, "sink write failed");
  assert.ok(
    sink.destroyCalls.some((error) => error?.message === "sink write failed"),
    "the sink is destroyed with the write failure",
  );

  await assert.rejects(writer.writeFrame("later"), /sink write failed/);
  assert.equal(sink.text, "ab\n", "a closed writer refuses later frames without writing");
});

test("close rejects the in-flight and queued frames and refuses new ones", async () => {
  const sink = new FakeSink({ holdCallbacks: true });
  const { writer } = collectingWriter(sink);

  const inflight = writer.writeFrame("inflight");
  const queued = writer.writeFrame("queued");
  const inflightRejection = assert.rejects(inflight, /boom/);
  const queuedRejection = assert.rejects(queued, /boom/);
  await tick();
  assert.deepEqual(sink.chunks.map((chunk) => chunk.text), ["inflight"]);

  writer.close(new Error("boom"));
  await Promise.all([inflightRejection, queuedRejection]);
  sink.releaseHeld();

  assert.ok(writer.isClosed);
  assert.ok(sink.destroyCalls.length >= 1, "close destroys the sink");
  await assert.rejects(writer.writeFrame("after"), /boom/);
  assert.equal(sink.text, "inflight", "no queued or later frame reaches the sink after close");
});

test("close on an idle writer destroys the sink exactly once", async () => {
  const sink = new FakeSink();
  const { writer } = collectingWriter(sink);

  writer.close(new Error("idle close"));
  writer.close(new Error("second close"));

  assert.equal(sink.destroyCalls.length, 1);
  assert.equal(sink.destroyCalls[0].message, "idle close", "the first close error wins");
  await assert.rejects(writer.writeFrame("frame"), /idle close/);
});

test("an oversized frame is sliced under the byte bound without splitting text", async () => {
  const sink = new FakeSink();
  const { writer, failures } = collectingWriter(sink);
  const body = "é".repeat(50_000);

  await writer.writeFrame(body);

  assert.ok(sink.chunks.length > 1, "the frame must be physically sliced");
  for (const chunk of sink.chunks) {
    assert.ok(
      chunk.bytes <= SIDECAR_FRAME_WRITE_LIMIT_BYTES,
      `chunk of ${chunk.bytes} bytes exceeds ${SIDECAR_FRAME_WRITE_LIMIT_BYTES}`,
    );
  }
  assert.equal(sink.text, `${body}\n`);
  assert.deepEqual(failures, []);
});
