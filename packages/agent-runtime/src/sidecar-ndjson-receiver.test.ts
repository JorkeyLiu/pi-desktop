import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NDJSON_HISTORY_ARRAY_PATHS, readNdjsonValues } from "@pi-desktop/shared";
import { ParentHostProxy } from "./parent-host-proxy.js";

// The sidecar entry (sidecar.ts) wires exactly this composition on
// process.stdin: readNdjsonValues -> hostProxy.handleParentMessage, with the
// invalid-frame diagnostic on stderr. The entry module itself cannot be
// imported in-process (it owns stdio), so this exercises the same receiver
// seam over a real stream with real chunking.
describe("sidecar receiver composition (readNdjsonValues -> ParentHostProxy)", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
  });

  it("resolves a >1 MiB session.get response streamed in slices, after a malformed frame", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: any, cb?: any) => {
      if (typeof cb === "function") cb();
      return true;
    }) as any);
    const proxy = new ParentHostProxy();
    const stream = new PassThrough();
    const invalid: number[] = [];
    const reader = readNdjsonValues(
      stream,
      { arrayPaths: NDJSON_HISTORY_ARRAY_PATHS },
      {
        onInvalid: (byteLength) => invalid.push(byteLength),
        onValue: (value) => {
          const msg = value as any;
          if (!msg || typeof msg !== "object") return;
          proxy.handleParentMessage(msg);
        },
      },
    );
    try {
      const pending = proxy.call<{ session?: { messages?: { id: string; content: string }[] } }>(
        "session.get",
        { id: "s1" },
        30_000,
      );
      const request = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
      const pad = "y".repeat(20000);
      const messages = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, role: "user", content: pad + i }));
      const bad = '{"id":"broken","result":{"session":{"messages":[{"id":}]}}}';
      const frame =
        JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { session: { id: "s1", messages } } }) + "\n";
      stream.write(bad + "\n");
      for (let i = 0; i < frame.length; i += 8191) stream.write(frame.slice(i, i + 8191));
      const detail = await pending;
      expect(invalid).toEqual([Buffer.byteLength(bad, "utf8")]);
      expect(detail.session?.messages).toHaveLength(60);
      expect(detail.session?.messages?.[59]?.id).toBe("m59");
      expect(detail.session?.messages?.[59]?.content).toHaveLength(20000 + 2);
    } finally {
      reader.close();
      stream.destroy();
      await proxy.dispose();
      stdout.mockRestore();
    }
  });

  it("routes a streamed error response to the pending call untouched", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: any, cb?: any) => {
      if (typeof cb === "function") cb();
      return true;
    }) as any);
    const proxy = new ParentHostProxy();
    const stream = new PassThrough();
    const reader = readNdjsonValues(
      stream,
      { arrayPaths: NDJSON_HISTORY_ARRAY_PATHS },
      {
        onInvalid: () => {},
        onValue: (value) => {
          const msg = value as any;
          if (!msg || typeof msg !== "object") return;
          proxy.handleParentMessage(msg);
        },
      },
    );
    try {
      const pending = proxy.call("session.get", { id: "s1" }, 10_000);
      const request = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
      const frame =
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: "Denied", data: { errorCode: "PERMISSION_DENIED" } },
        }) + "\n";
      for (let i = 0; i < frame.length; i += 7) stream.write(frame.slice(i, i + 7));
      await expect(pending).rejects.toMatchObject({
        code: -32000,
        errorCode: "PERMISSION_DENIED",
        data: { errorCode: "PERMISSION_DENIED" },
      });
    } finally {
      reader.close();
      stream.destroy();
      await proxy.dispose();
      stdout.mockRestore();
    }
  });
});
