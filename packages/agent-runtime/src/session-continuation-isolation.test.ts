import { describe, expect, it, vi } from "vitest";
import {
  normalizeContext,
  registerSessionResourceCleanup,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { DesktopAgentRuntime } from "./runtime.js";
import { compactionRequestOptions } from "./compaction-request.js";
import { subagentModelBinding } from "./subagent-model-binding.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

/**
 * Server-side message threads are keyed by session id. The main turn may
 * continue its own thread, but a delegate shares the parent's session id for
 * gateway affinity and compaction reuses the session after a restart, so both
 * must opt out with `disableContinuation` instead of continuing or replacing
 * the parent's thread. Dispose must release pi-ai's per-session provider
 * state once nothing can send for it.
 */

const haiku = Object.values(ANTHROPIC_MODELS).find((model) => model.id === "claude-haiku-4-5");
if (!haiku) throw new Error("Missing published Haiku model");

const provider: RuntimeProviderConfig = {
  id: "anthropic-fixture",
  name: "Anthropic fixture",
  vendorKey: "anthropic",
  baseUrl: "https://api.anthropic.com",
  apiStyle: "anthropic_messages",
  modelId: haiku.id,
  apiKey: "fixture",
  authKind: "api_key",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
};

const model = {
  ...haiku,
  provider: "anthropic-fixture",
} as Model<"anthropic-messages">;

function anthropicStreamEvent(type: string, payload: string): string {
  return `event: ${type}\ndata: ${payload}`;
}

function anthropicStreamResponse(): Response {
  return new Response(
    [
      anthropicStreamEvent("message_start", `{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"${haiku!.id}","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}`),
      anthropicStreamEvent("content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`),
      anthropicStreamEvent("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}`),
      anthropicStreamEvent("content_block_stop", `{"type":"content_block_stop","index":0}`),
      anthropicStreamEvent("message_delta", `{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}`),
      anthropicStreamEvent("message_stop", `{"type":"message_stop"}`),
    ].join("\n\n") + "\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("server-side continuation isolation", () => {
  it("compaction opts out of thread continuation while keeping the session id", () => {
    const options = compactionRequestOptions({
      provider,
      sessionId: "compact-session",
      model: model as Model<Api>,
      context: { messages: [] },
    });
    expect(options.sessionId).toBe("compact-session");
    expect(options.disableContinuation).toBe(true);
  });

  it("a delegate turn never sends a thread create or continue", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      async (_url: unknown, init?: RequestInit) => {
        if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
        return anthropicStreamResponse();
      },
    );
    try {
      const binding = subagentModelBinding(
        { provider, thinkingLevel: "off", sessionId: "delegate-session" },
        { claim: () => undefined },
      );
      const result = await binding
        .streamFn(
          binding.model,
          normalizeContext({
            messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
          }),
          {},
        )
        .result();
      expect(result.stopReason).toBe("stop");
      expect(bodies.length).toBeGreaterThan(0);
      for (const body of bodies) {
        expect(body).not.toHaveProperty("thread");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("dispose releases pi-ai session resources for the runtime session", async () => {
    const seen: Array<string | undefined> = [];
    const unregister = registerSessionResourceCleanup((sessionId) => {
      seen.push(sessionId);
    });
    try {
      const runtime = new DesktopAgentRuntime({
        sessionId: "dispose-cleanup-session",
        mode: "agent",
        provider,
        thinkingLevel: "off",
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        history: [],
        host: { call: (async () => undefined) as never, onEvent: () => {} } as never,
        onEvent: () => {},
      });
      try {
        await runtime.dispose();
      } finally {
        // dispose() is idempotent-safe; a second call must not throw.
        await runtime.dispose().catch(() => undefined);
      }
      expect(seen).toContain("dispose-cleanup-session");
    } finally {
      unregister();
    }
  });
});
