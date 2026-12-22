/**
 * Attachment normalization at the sidecar boundary for user-direct
 * subagent input (`agent.steerSubagent` / `agent.continueSubagent`).
 *
 * Electron main emits two fields over one `prepared` array (same order,
 * one-to-one): `attachments` carry durable refs only (path/name/kind/
 * mimeType/size, never bytes) and `images` carry the dispatch-only base64
 * (`data`/`mimeType`/`name`). The runtime's existing contract reads image
 * bytes from `attachments[].data` (`parseChildInputImages`), so this
 * boundary adapter fills a missing `data` (and a missing `mimeType`) from
 * the ordinally corresponding `images` entry. An entry that already has
 * `data` keeps it. With no `images` field the attachments pass through
 * unchanged, which is the headless direct-call shape that already carries
 * `data`. Runtime validation (image cap, mime checks) stays downstream and
 * unmodified.
 */
import type { AgentPromptAttachment } from "@pi-desktop/shared";

/** Shared prompt-attachment contract plus the transient dispatch-only bytes. */
export type SubagentInputAttachment = AgentPromptAttachment & { data?: string };

type WireImage = { data?: unknown; mimeType?: unknown; name?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Resolve the attachment list to hand the runtime for one subagent input.
 * Returns `undefined` when the wire carried no attachment array (callers
 * then omit the field, exactly as before).
 */
export function resolveSubagentInputAttachments(params: {
  attachments?: unknown;
  images?: unknown;
}): SubagentInputAttachment[] | undefined {
  if (!Array.isArray(params.attachments)) return undefined;
  const attachments = params.attachments as SubagentInputAttachment[];
  if (!Array.isArray(params.images) || params.images.length === 0) {
    return attachments;
  }
  const images = params.images as WireImage[];
  return attachments.map((attachment, index) => {
    const image = images[index];
    if (!isRecord(attachment) || !isRecord(image)) return attachment;
    const hasData = nonEmptyString(attachment.data) !== undefined;
    const fillData = nonEmptyString(image.data);
    const fillMime = nonEmptyString(image.mimeType);
    if (hasData && nonEmptyString(attachment.mimeType) !== undefined) {
      return attachment;
    }
    return {
      ...attachment,
      ...(hasData ? {} : fillData ? { data: image.data as string } : {}),
      ...(nonEmptyString(attachment.mimeType) === undefined && fillMime
        ? { mimeType: fillMime }
        : {}),
    };
  });
}
