import { useTranslation } from "react-i18next";
import { useId } from "react";
import {
  isDelegationHandoffActivityTiming,
  type DelegationHandoffCheckpoint,
  type UiMessage,
} from "@pi-desktop/shared";
import { IconChevronRight } from "../../../components/icons";
import { BlockHead } from "../../../components/tool/BlockHead";
import { formatToolDuration } from "../../../lib/tool-display";
import { toolResultPayload } from "../../../lib/tool-presentation";
import { disclosureKey, useAutomaticDisclosure } from "./disclosure";
import { HandoffSummaryBody } from "./HandoffSummaryBody";

/**
 * The delegate-visible tool a subagent rolls its own context over through.
 * The runtime owns the name (`SUBAGENT_HANDOFF_TOOL_NAME`); the renderer only
 * reads the persisted result, so the string is duplicated here rather than
 * crossing the process boundary for it.
 */
const HANDOFF_TOOL_NAME = "SubagentHandoff";

/** One accepted handoff: the text its author wrote for its future self. */
export type HandoffCheckpointView = {
  /** The whole authored handoff, exactly as submitted. */
  text: string;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The checkpoint one tool row is, or null when it is not one.
 *
 * Only a *persisted acceptance* is a checkpoint: the runtime records
 * `details.accepted: true` on the result of a submission it installed, and a
 * rejected submission comes back as an error. A call that is still preparing,
 * executing, or was refused therefore stays the ordinary tool row with its own
 * lifecycle status; nothing about pending/running/error is inferred from the
 * submitted text.
 *
 * The submitted text never reaches the result — `details` carries only
 * acceptance — so the body reads the call's own free-form `handoff` argument.
 * A row whose argument is missing or blank is left to the ordinary tool row as
 * well.
 */
export function handoffCheckpoint(message: UiMessage): HandoffCheckpointView | null {
  if (message.role !== "tool" || message.toolName !== HANDOFF_TOOL_NAME) return null;
  if (message.isError || message.toolStatus !== "success") return null;
  const details = record(toolResultPayload(message));
  if (details?.accepted !== true) return null;
  const submitted = record(message.toolArgs);
  const text = typeof submitted?.handoff === "string" ? submitted.handoff.trim() : "";
  if (!text) return null;
  return { text };
}

/**
 * One accepted context rollover in a delegate's transcript, drawn in the
 * context-compaction row's visual pattern: a centred muted label between the
 * rows it separates.
 *
 * It is not `role="separator"` like the compaction row: this row carries a
 * disclosure, and a separator makes its content presentational — the expand
 * button would disappear from the accessibility tree. The row is therefore a
 * labelled group whose only control states `aria-expanded`/`aria-controls` and
 * is reachable and activatable from the keyboard.
 *
 * The row carries no tool arguments and no result text: the collapsed line
 * says only which checkpoint it is — its title and its position among the
 * tab's accepted handoffs — and the body is the authored handoff in full.
 * Nothing here is editable; the body's one action copies the handoff verbatim.
 */
export function SubagentHandoffCheckpointRow({
  message,
  times,
}: {
  message: UiMessage;
  /** Position of this checkpoint among the transcript's accepted handoffs. */
  times?: number;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const view = handoffCheckpoint(message);
  const disclosure = useAutomaticDisclosure(
    false,
    undefined,
    disclosureKey("handoff", message.id),
  );
  if (!view) return null;
  const { open, toggle, bodyRef, titleRef, bodyEvents } = disclosure;
  const title =
    times === undefined
      ? t("chat.subagentHandoffCheckpoint")
      : t("chat.subagentHandoffCheckpointCount", { times });
  return (
    <div className="transcript-handoff-row" role="group" aria-label={title} data-message-id={message.id}>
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
          <HandoffCheckpointBody text={view.text} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The whole authored handoff, presented like any other tool detail section: a
 * translated section heading with a copy control, then the text itself.
 *
 * The heading names what the box holds rather than repeating the checkpoint
 * title that already sits above it, and the copy control hands the reader every
 * character the delegate submitted — the whole string, never a shortened or
 * clamped view — with the shared copied feedback of `BlockHead`.
 *
 * The text was written by a model, so it is untrusted input: it reaches the
 * reader as a React text node, never as HTML or as parsed markdown. Authored
 * line breaks, indentation, and list markers are preserved by CSS
 * (`white-space: pre-wrap`) instead of being interpreted, so a handoff that is
 * organized as bullets still reads as the author wrote it.
 */
export function HandoffCheckpointBody({ text }: { text: string }) {
  const { t } = useTranslation();
  return (
    <>
      <BlockHead label={t("chat.subagentHandoffCheckpointBody")} copy={text} />
      <div className="transcript-handoff-prose selectable">{text}</div>
    </>
  );
}

/**
 * One installed runtime self-handoff in a delegate's transcript, anchored
 * at the last child row its context absorbed. Unlike the legacy
 * `SubagentHandoff` tool row above (plain-text body, unchanged), this row
 * reads the durable checkpoint the runtime persisted on the `Task` record
 * and renders its summary through the restricted Markdown body. It is
 * numbered with the legacy checkpoints by transcript position (the caller
 * passes `times`), collapsed by default, and carries the checkpoint's
 * real generation, delegation, and anchor identities. This auxiliary row
 * deliberately carries NO `data-message-id`: that attribute owns the real
 * child row it anchors after (`data-through-row-id`), and duplicating it
 * breaks message-id uniqueness, deep links, and search focus. Its own
 * identity is the checkpoint testid plus delegation/generation/through.
 */
export function RuntimeHandoffCheckpointRow({
  checkpoint,
  times,
}: {
  checkpoint: DelegationHandoffCheckpoint;
  /** Position among this tab's handoffs (legacy + runtime), in order. */
  times?: number;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const disclosure = useAutomaticDisclosure(
    false,
    undefined,
    disclosureKey(
      "runtime-handoff",
      checkpoint.delegationId,
      String(checkpoint.generation),
      checkpoint.throughRowId,
    ),
  );
  const { open, toggle, bodyRef, titleRef, bodyEvents } = disclosure;
  const title =
    times === undefined
      ? t("chat.subagentHandoffCheckpoint")
      : t("chat.subagentHandoffCheckpointCount", { times });
  const timing = isDelegationHandoffActivityTiming(checkpoint.handoffActivity)
    ? checkpoint.handoffActivity
    : undefined;
  return (
    <div
      className="transcript-handoff-row"
      role="group"
      aria-label={title}
      data-testid="subagent-handoff-checkpoint"
      data-through-row-id={checkpoint.throughRowId}
      data-delegation-id={checkpoint.delegationId}
      data-generation={checkpoint.generation}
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
          {timing ? (
            <div className="handoff-runtime-timing">
              {formatToolDuration((timing.endedAt - timing.startedAt) / 1000)}
              {" · "}
              {timing.attempts}/{timing.maxAttempts}
            </div>
          ) : null}
          <HandoffSummaryBody text={checkpoint.summary} />
        </div>
      ) : null}
    </div>
  );
}
