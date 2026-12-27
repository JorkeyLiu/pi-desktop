import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ContextCompactionMark,
  SessionGetHandoffSummaryRequest,
  SessionGetHandoffSummaryResult,
} from "@pi-desktop/shared";
import { IconChevronRight } from "../../../components/icons";
import { api } from "../../../lib/api";
import {
  contextRebuildMetric,
  contextRebuildSavingsPercent,
} from "../../../lib/context-rebuild";
import {
  isExactHandoffSummary,
  mainHandoffOf,
} from "../../../lib/handoff-visibility";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { HandoffSummaryBody } from "./HandoffSummaryBody";
import { disclosureKey, useAutomaticDisclosure } from "./disclosure";

export type HandoffSummaryLoader = (
  request: SessionGetHandoffSummaryRequest,
) => Promise<SessionGetHandoffSummaryResult>;

const defaultLoader: HandoffSummaryLoader = (request) => api.getHandoffSummary(request);

type SummaryState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "loaded"; text: string }
  | { kind: "unavailable" };

/**
 * The transcript trace of one installed main-session handoff: a distinct
 * centred divider (never a rebuild row, never "message flow") whose
 * disclosure lazily reads the authored summary body on first expand only.
 *
 * The read is identity-exact and stale-safe: every request carries the
 * mark's pinned checkpoint id, validated generation, and through-message
 * id, and a response that does not exactly answer that identity — or that
 * lands after the row collapsed, unmounted, or changed identity — is
 * discarded. A loaded body is cached for the row's lifetime, so reopening
 * shows it again without a refetch; a null or failed read offers an
 * explicit retry and never invents text. The renderer never persists the
 * fetched body.
 */
export function MainHandoffCheckpointRow({
  mark,
  sessionId: sessionIdProp,
  loadSummary = defaultLoader,
}: {
  mark: ContextCompactionMark;
  sessionId?: string;
  loadSummary?: HandoffSummaryLoader;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const slotSessionId = useSlotSessionId();
  const sessionId = sessionIdProp ?? (slotSessionId || undefined);
  const identity = mainHandoffOf(mark);
  const generation = identity?.generation ?? mark.generation;
  const disclosure = useAutomaticDisclosure(
    false,
    undefined,
    disclosureKey("main-handoff", mark.id),
  );
  const { open, toggle, bodyRef, titleRef, bodyEvents } = disclosure;

  const identityKey = `${mark.id}:${generation}:${mark.throughMessageId}:${sessionId ?? ""}`;
  // State is keyed by identity: a record stored for a previous identity is
  // never rendered for the current one, so an identity change while open
  // reads as idle and the load effect below (keyed on identity) starts a
  // fresh exact read — it can never observe the old identity's loaded
  // state and go blank.
  const [record, setRecord] = useState<{ identityKey: string; state: SummaryState }>({
    identityKey: "",
    state: { kind: "idle" },
  });
  const state: SummaryState =
    record.identityKey === identityKey ? record.state : { kind: "idle" };
  const setState = (next: SummaryState) => setRecord({ identityKey, state: next });
  const requestTokenRef = useRef(0);
  const cacheRef = useRef<{ identity: string; text: string } | null>(null);
  const seenIdentityRef = useRef(identityKey);

  // Collapsing, unmounting, or changing identity cancels any flight: its
  // late response is stale by definition and must not paint. The token bump
  // alone is not enough on collapse — a loading record for this identity
  // must return to idle, or reopening would observe `loading`, skip the
  // load effect, and spin forever. The reset is identity-keyed and
  // functional, so it touches only this identity's loading record; a
  // loaded body (and its cache) survives collapse for a non-empty reopen.
  // Changing identity also drops the cached body (it answers a different
  // request).
  useEffect(() => {
    if (seenIdentityRef.current !== identityKey) {
      seenIdentityRef.current = identityKey;
      requestTokenRef.current += 1;
      if (cacheRef.current && cacheRef.current.identity !== identityKey) {
        cacheRef.current = null;
      }
    }
    if (!open) {
      requestTokenRef.current += 1;
      setRecord((current) =>
        current.identityKey === identityKey && current.state.kind === "loading"
          ? { identityKey, state: { kind: "idle" } }
          : current,
      );
    }
  }, [open, identityKey]);

  // Unmount cancels the flight AND returns a loading record to idle, for
  // the same reason collapse does: a remount of this same component
  // instance (React StrictMode's simulated unmount/remount in dev, or a
  // remount that reuses state) must be able to issue a fresh exact read
  // instead of observing an orphaned `loading` record forever. The reset
  // is identity-keyed; a loaded body survives.
  useEffect(
    () => () => {
      requestTokenRef.current += 1;
      setRecord((current) =>
        current.identityKey === identityKey && current.state.kind === "loading"
          ? { identityKey, state: { kind: "idle" } }
          : current,
      );
    },
    // Cleanup must name the identity whose flight it cancels; identityKey
    // is the keyed record's own identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const load = () => {
    if (!sessionId) {
      setState({ kind: "unavailable" });
      return;
    }
    const cached = cacheRef.current;
    if (cached && cached.identity === identityKey) {
      setState({ kind: "loaded", text: cached.text });
      return;
    }
    const token = ++requestTokenRef.current;
    setState({ kind: "loading" });
    const request: SessionGetHandoffSummaryRequest = {
      sessionId,
      checkpointId: mark.id,
      generation,
      throughMessageId: mark.throughMessageId,
    };
    void loadSummary(request).then(
      (result) => {
        if (requestTokenRef.current !== token) return;
        if (isExactHandoffSummary(result, request)) {
          cacheRef.current = { identity: identityKey, text: result.text };
          setState({ kind: "loaded", text: result.text });
        } else {
          setState({ kind: "unavailable" });
        }
      },
      () => {
        if (requestTokenRef.current !== token) return;
        setState({ kind: "unavailable" });
      },
    );
  };

  useEffect(() => {
    if (open && state.kind === "idle") load();
    // `load` reads the current identity/session/loader and `state` is the
    // identity-keyed projection above; the effect is keyed on the expand
    // transition and the identity, which is the whole point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, identityKey]);

  const metric = contextRebuildMetric(mark);
  const savings = metric ? contextRebuildSavingsPercent(metric) : undefined;
  const title =
    savings === undefined
      ? t("chat.mainHandoffRow", { generation })
      : t("chat.mainHandoffRowSavings", { generation, percent: savings });

  return (
    <div
      className="transcript-handoff-row transcript-main-handoff-row"
      role="group"
      aria-label={title}
      data-testid="main-handoff-checkpoint"
      data-message-id={mark.throughMessageId}
      data-checkpoint-id={mark.id}
      data-generation={generation}
      data-through-message-id={mark.throughMessageId}
    >
      <button
        ref={titleRef}
        type="button"
        className="transcript-handoff-head"
        data-testid="handoff-summary-toggle"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={toggle}
      >
        <span className="transcript-handoff-label">{title}</span>
        <span className="transcript-handoff-caret" aria-hidden="true">
          <IconChevronRight size={12} />
        </span>
      </button>
      {open ? (
        <div
          className="transcript-handoff-body"
          id={detailsId}
          ref={bodyRef}
          {...bodyEvents}
        >
          {state.kind === "loaded" ? (
            <HandoffSummaryBody text={state.text} />
          ) : state.kind === "loading" ? (
            <div className="handoff-summary-status" role="status">
              {t("chat.handoffSummaryLoading")}
            </div>
          ) : state.kind === "unavailable" ? (
            <div className="handoff-summary-status" role="status">
              <span>{t("chat.handoffSummaryUnavailable")}</span>
              <button
                type="button"
                className="handoff-summary-retry"
                onClick={load}
              >
                {t("chat.handoffSummaryRetry")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
