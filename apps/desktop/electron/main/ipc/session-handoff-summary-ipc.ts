import {
  ErrorCodes,
  IPC,
  type SessionGetHandoffSummaryRequest,
  type SessionHandoffSummary,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type SessionHandoffSummaryIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
};

function invalidHandoffSummaryRequest(reason: string): Error {
  return Object.assign(new Error(reason), {
    errorCode: ErrorCodes.INVALID_ARGUMENT,
  });
}

/**
 * Strict shape for the lazy handoff-summary read. The renderer pins the
 * checkpoint identity it already holds; every field must be present and
 * well-formed before anything is forwarded, so a malformed or oversized
 * request never reaches the host. `native-pi:`/`remote:` session ids are
 * refused here too: this read is served only by the local host's durable
 * chain, exactly like the other local-session session reads.
 */
function parseSessionGetHandoffSummaryInput(
  input: unknown,
): SessionGetHandoffSummaryRequest {
  const record =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const text = (name: string): string => {
    const value = record[name];
    if (typeof value !== "string" || !value.trim() || value.length > 512) {
      throw invalidHandoffSummaryRequest(`${name} must be a non-empty string`);
    }
    return value;
  };
  const sessionId = text("sessionId");
  if (sessionId.startsWith("native-pi:") || sessionId.startsWith("remote:")) {
    throw Object.assign(
      new Error("Handoff summary read requires a local session"),
      { errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE },
    );
  }
  const generation = record.generation;
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    throw invalidHandoffSummaryRequest("generation must be a positive integer");
  }
  return {
    sessionId,
    checkpointId: text("checkpointId"),
    generation,
    throughMessageId: text("throughMessageId"),
  };
}

/**
 * The host answer re-validated at the Electron boundary: only an object
 * naming exactly the requested checkpoint (generation and anchor included)
 * with a non-blank string body crosses to the renderer. Anything else —
 * including a host that answered a different checkpoint — reads as no
 * summary, never as another checkpoint's body.
 */
function handoffSummaryResult(
  value: unknown,
  request: SessionGetHandoffSummaryRequest,
): SessionHandoffSummary | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    record.checkpointId !== request.checkpointId ||
    record.generation !== request.generation ||
    record.throughMessageId !== request.throughMessageId ||
    typeof record.text !== "string" ||
    !record.text.trim()
  ) {
    return null;
  }
  return {
    checkpointId: request.checkpointId,
    generation: request.generation,
    throughMessageId: request.throughMessageId,
    text: record.text,
  };
}

/**
 * The lazy main-handoff summary read: a thin, strict forwarder to the
 * host's internal `session.getHandoffSummary`. The body crosses only when
 * the renderer expands its handoff node; nothing here logs or persists it,
 * and the channel is a renderer IPC only — it is deliberately not exposed
 * to plugin panels.
 */
export function registerSessionHandoffSummaryIpc({
  registrar,
  getHost,
}: SessionHandoffSummaryIpcDependencies): void {
  registrar.handle(
    IPC.invoke.sessionGetHandoffSummary,
    async (input: unknown): Promise<SessionHandoffSummary | null> => {
      const request = parseSessionGetHandoffSummaryInput(input);
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      const summary = await host.call("session.getHandoffSummary", request);
      return handoffSummaryResult(summary, request);
    },
  );
}
