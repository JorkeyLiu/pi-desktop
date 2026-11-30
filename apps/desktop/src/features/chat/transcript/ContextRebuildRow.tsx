import { useTranslation } from "react-i18next";
import { useId } from "react";
import type { ContextCompactionMark } from "@pi-desktop/shared";
import { IconChevronRight } from "../../../components/icons";
import {
  contextRebuildStats,
  isTaskFlowCompaction,
} from "../../../lib/context-rebuild";
import { disclosureKey, useAutomaticDisclosure } from "./disclosure";

/**
 * One context rebuild in the transcript, drawn in the context-compaction row's
 * visual pattern: a centred muted label between the rows it separates.
 *
 * A rebuilt checkpoint is deterministic, not authored. Its `summary` is a fixed
 * marker the runtime writes so a checkpoint can be persisted and replayed, and
 * this row never presents that marker as a task narrative. The collapsed line
 * states only what the row is and which checkpoint it installed; opening it
 * lists the counts the checkpoint actually recorded — how many transcript
 * messages it read, how many user and assistant messages it kept, and how much
 * tool traffic, thinking, and dead messages it folded or dropped. Facts the
 * checkpoint did not record are omitted rather than estimated, and the counts
 * describe the rebuilt window itself: nothing the reader wrote is presented as
 * shortened.
 *
 * The row is a labelled group rather than `role="separator"`: it carries a
 * disclosure, and a separator makes its content presentational, which would
 * hide the expand control from the accessibility tree.
 */
export function ContextRebuildRow({
  mark,
}: {
  mark: ContextCompactionMark;
}) {
  const { t, i18n } = useTranslation();
  const detailsId = useId();
  const disclosure = useAutomaticDisclosure(
    false,
    undefined,
    disclosureKey("contextRebuild", mark.id),
  );
  const stats = contextRebuildStats(mark);
  const { open, toggle, bodyRef, titleRef, bodyEvents } = disclosure;
  const title = t("chat.contextRebuildRow");
  const formatCount = (count: number) =>
    new Intl.NumberFormat(i18n.language || "en").format(count);
  const facts: { key: string; label: string; value: string }[] = [
    {
      key: "boundary",
      label: t("chat.contextRebuildBoundary"),
      value: t("chat.contextRebuildBoundaryValue"),
    },
  ];
  if (stats) {
    facts.push(
      {
        key: "sourceMessages",
        label: t("chat.contextRebuildSourceMessages"),
        value: formatCount(stats.sourceMessages),
      },
      {
        key: "preservedUsers",
        label: t("chat.contextRebuildPreservedUsers"),
        value: formatCount(stats.preservedUsers),
      },
      {
        key: "preservedAssistants",
        label: t("chat.contextRebuildPreservedAssistants"),
        value: formatCount(stats.preservedAssistants),
      },
      {
        key: "toolReceipts",
        label: t("chat.contextRebuildToolReceipts"),
        value: formatCount(stats.toolReceipts),
      },
    );
    if (stats.delegations > 0) {
      facts.push({
        key: "delegations",
        label: t("chat.contextRebuildDelegations"),
        value: formatCount(stats.delegations),
      });
    }
    if (stats.droppedThinking > 0) {
      facts.push({
        key: "droppedThinking",
        label: t("chat.contextRebuildDroppedThinking"),
        value: formatCount(stats.droppedThinking),
      });
    }
    if (stats.droppedMessages > 0) {
      facts.push({
        key: "droppedMessages",
        label: t("chat.contextRebuildDroppedMessages"),
        value: formatCount(stats.droppedMessages),
      });
    }
  }
  return (
    <div
      className="transcript-rebuild-row"
      role="group"
      aria-label={title}
      data-checkpoint-id={mark.id}
    >
      <button
        ref={titleRef}
        type="button"
        className="transcript-rebuild-head"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={toggle}
      >
        <span className="transcript-rebuild-label">{title}</span>
        <span className="transcript-rebuild-detail">
          {t("chat.contextRebuildRowDetail", { times: mark.generation })}
        </span>
        <span className="transcript-rebuild-caret" aria-hidden="true">
          <IconChevronRight size={12} />
        </span>
      </button>
      {open ? (
        <div
          className="transcript-rebuild-body"
          id={detailsId}
          ref={bodyRef}
          {...bodyEvents}
        >
          <dl className="transcript-rebuild-facts">
            {facts.map((fact) => (
              <div className="transcript-rebuild-fact" key={fact.key}>
                <dt>{fact.label}</dt>
                <dd data-fact={fact.key}>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
    </div>
  );
}

/** Whether a mark is drawn by the rebuild row instead of the compaction row. */
export function isContextRebuildMark(mark: ContextCompactionMark): boolean {
  return isTaskFlowCompaction(mark);
}
