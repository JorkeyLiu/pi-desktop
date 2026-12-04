import type { ChatTextSegment } from "./chat-links";

const MAX_MESSAGE_CANDIDATES = 32;
const MAX_CONCURRENT_LOOKUPS = 4;
type FileSegment = Extract<ChatTextSegment, { kind: "target" }> & {
  target: { kind: "file"; path: string };
};

/** Explicit composer refs need no speculative lookup to retain their chip. */
function needsVerification(segment: ChatTextSegment): segment is FileSegment {
  return segment.kind === "target" && segment.target.kind === "file" &&
    !segment.text.startsWith("@");
}

export function verifiedChatSegments(
  segments: ChatTextSegment[],
  verified: ReadonlySet<string>,
  displayName?: (path: string) => string | undefined,
): ChatTextSegment[] {
  return segments.map((segment) => {
    if (!needsVerification(segment) || !verified.has(segment.target.path)) {
      return needsVerification(segment) ? { kind: "text", text: segment.text } : segment;
    }
    const name = displayName?.(segment.target.path);
    return name ? { ...segment, label: name } : segment;
  });
}

/** Deduplicate and bound speculative work before starting any IPC. */
export function chatFileCandidates(
  segments: ChatTextSegment[],
  known: ReadonlySet<string> = new Set(),
): string[] {
  const paths = new Set<string>();
  for (const segment of segments) {
    if (needsVerification(segment) && !known.has(segment.target.path)) {
      paths.add(segment.target.path);
      if (paths.size === MAX_MESSAGE_CANDIDATES) break;
    }
  }
  return [...paths];
}

/** Unverified candidates remain readable text on failure or cancellation. */
export async function resolveChatFiles<T>(
  paths: readonly string[],
  resolve: (path: string) => Promise<T | null>,
  signal: AbortSignal,
  onError: () => void,
): Promise<Map<string, T>> {
  const resolved = new Map<string, T>();
  for (const path of paths) {
    if (signal.aborted) break;
    try {
      const value = await resolve(path);
      if (signal.aborted) break;
      if (value !== null) resolved.set(path, value);
    } catch {
      if (!signal.aborted) onError();
    }
  }
  return resolved;
}

/** The confirmed subset of `paths`, for callers that only need existence. */
export async function verifyChatFiles(
  paths: readonly string[],
  resolve: (path: string) => Promise<boolean>,
  signal: AbortSignal,
  onError: () => void,
): Promise<Set<string>> {
  const resolved = await resolveChatFiles(
    paths,
    async (path) => ((await resolve(path)) ? true : null),
    signal,
    onError,
  );
  return new Set(resolved.keys());
}

/**
 * Share a small IPC budget across visible message rows; abort queued work.
 * Resolves null when the caller's signal aborted before or during the lookup,
 * so a caller awaiting a value treats cancellation as "no answer".
 */
export function createChatFileVerificationQueue() {
  let active = 0;
  const pending: Array<() => void> = [];
  const drain = () => {
    while (active < MAX_CONCURRENT_LOOKUPS && pending.length) pending.shift()?.();
  };
  return <T>(resolve: () => Promise<T>, signal: AbortSignal): Promise<T | null> =>
    new Promise((accept, reject) => {
      if (signal.aborted) { accept(null); return; }
      const cancel = () => {
        const index = pending.indexOf(run);
        if (index >= 0) pending.splice(index, 1);
        accept(null);
      };
      const run = () => {
        signal.removeEventListener("abort", cancel);
        active += 1;
        Promise.resolve().then(() => signal.aborted ? null : resolve()).then(accept, reject).finally(() => {
          active -= 1;
          drain();
        });
      };
      signal.addEventListener("abort", cancel, { once: true });
      pending.push(run);
      drain();
    });
}
