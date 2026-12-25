import type { UiMessage } from "@pi-desktop/shared";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "./session-runtime";
import type { StoreAccess, StoreGet } from "../slices/types";

/**
 * Verified canonical input for an explicit transcript action.
 *
 * `needsPublish` separates reading canonical rows from replacing the live
 * transcript with them: submission actions publish the read, while merely
 * opening an editor consumes only its target row and leaves the live view,
 * cache, and history window untouched.
 */
export interface TranscriptActionInput {
  sessionId: string;
  messages: UiMessage[];
  needsPublish: boolean;
}

/** One bounded single-target read: the transport edge behind the editor. */
export type TranscriptTargetRead = (
  sessionId: string,
  messageId: string,
) => Promise<UiMessage[] | null>;

/**
 * The currency snapshot every action read starts from: the active session
 * must be idle and unaborted when the read begins, and must still be the
 * same rows when it ends. Shared so the editor's narrow read and the
 * submission actions' full read carry one safety policy, not two.
 */
interface ActionReadSnapshot {
  sessionId: string;
  messagesAtStart: UiMessage[];
}

function beginActionRead(get: StoreGet, signal?: AbortSignal): ActionReadSnapshot | null {
  const state = get();
  if (signal?.aborted || !state.activeSessionId || state.isRunning) return null;
  return { sessionId: state.activeSessionId, messagesAtStart: state.messages };
}

function actionReadIsCurrent(
  get: StoreGet,
  snapshot: ActionReadSnapshot,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted) return false;
  const current = get();
  return current.activeSessionId === snapshot.sessionId && !current.isRunning &&
    !current.selectingSessionId && current.messages === snapshot.messagesAtStart;
}

function reportActionReadFailure(
  get: StoreGet,
  snapshot: ActionReadSnapshot,
  signal: AbortSignal | undefined,
  error: unknown,
) {
  if (!signal?.aborted && get().activeSessionId === snapshot.sessionId)
    get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
}

/**
 * The target row when the loaded window is already complete: no older page,
 * no display cap, and no reduced-child projection can make the live row a
 * clipped stand-in for the stored one.
 */
function completeWindowTarget(
  state: Pick<AppState, "messages" | "sessionHistory">,
  sessionId: string,
  messageId: string,
): UiMessage | undefined {
  const history = state.sessionHistory[sessionId];
  if (history?.hasMoreBefore || history?.contentLimited || history?.childPayloadProjected || history?.childRunFactsProjected) return undefined;
  return state.messages.find((message) => message.id === messageId);
}

function editableUserMessage(message: UiMessage | undefined): UiMessage | null {
  return message?.role === "user" && !message.sessionMessage ? message : null;
}

/** Load canonical action input only when an explicit action targets old history. */
export async function loadTranscriptActionInput(
  { get }: Pick<StoreAccess, "get">,
  runtime: Pick<SessionRuntime, "loadFullSessionMessages">,
  messageId: string,
  signal?: AbortSignal,
): Promise<TranscriptActionInput | null> {
  const snapshot = beginActionRead(get, signal);
  if (!snapshot) return null;
  if (completeWindowTarget(get(), snapshot.sessionId, messageId)) {
    return { sessionId: snapshot.sessionId, messages: snapshot.messagesAtStart, needsPublish: false };
  }
  let messages;
  try {
    // Cache ownership is checked after this asynchronous read, too: a new
    // turn may have already appended a live tail while the read was pending.
    messages = await runtime.loadFullSessionMessages(snapshot.sessionId, false);
  } catch (error) {
    reportActionReadFailure(get, snapshot, signal, error);
    return null;
  }
  if (!messages || !actionReadIsCurrent(get, snapshot, signal)) return null;
  if (!messages.some((message) => message.id === messageId)) return null;
  return { sessionId: snapshot.sessionId, messages, needsPublish: true };
}

/**
 * Load only the editor's target row, uncapped, for opening an edit form.
 *
 * The read is bounded at the transport (one row around the target, no
 * content limit) and never enters the full action input above: opening —
 * and cancelling — an editor must not restore complete history. The answer
 * is validated to the exact requested user row either way, because some
 * transports answer a latest-page fallback when the target is missing
 * instead of nothing. Submitting the edit still full-hydrates through
 * `prepareTranscriptAction`.
 */
export async function loadUserMessageForEdit(
  { get }: Pick<StoreAccess, "get">,
  readTarget: TranscriptTargetRead,
  messageId: string,
  signal?: AbortSignal,
): Promise<UiMessage | null> {
  const snapshot = beginActionRead(get, signal);
  if (!snapshot) return null;
  const live = completeWindowTarget(get(), snapshot.sessionId, messageId);
  if (live) return editableUserMessage(live);
  let messages: UiMessage[] | null;
  try {
    messages = await readTarget(snapshot.sessionId, messageId);
  } catch (error) {
    reportActionReadFailure(get, snapshot, signal, error);
    return null;
  }
  if (!messages || !actionReadIsCurrent(get, snapshot, signal)) return null;
  const target = messages.find((message) => message.id === messageId);
  return editableUserMessage(target);
}

/**
 * Publishing preparation for submission actions (edit, retry): the verified
 * canonical input replaces the live transcript and its cache, as before.
 */
export async function prepareTranscriptAction(
  { get, set }: StoreAccess,
  runtime: Pick<SessionRuntime, "loadFullSessionMessages" | "cacheSessionTranscript">,
  messageId: string,
  signal?: AbortSignal,
) {
  const input = await loadTranscriptActionInput({ get }, runtime, messageId, signal);
  if (!input) return null;
  if (!input.needsPublish) return get();
  const current = get();
  if (current.activeSessionId !== input.sessionId || current.isRunning || current.selectingSessionId) return null;
  runtime.cacheSessionTranscript(input.sessionId, input.messages, { messageStart: 0, hasMoreBefore: false });
  set({ messages: input.messages, sessionHistory: {
    ...current.sessionHistory, [input.sessionId]: { messageStart: 0, hasMoreBefore: false },
  } });
  return get();
}
