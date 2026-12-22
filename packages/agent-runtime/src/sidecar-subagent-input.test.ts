/**
 * Sidecar boundary normalization for user-direct subagent input.
 *
 * Electron main (`prepareSubagentImages`) sends, over one prepared array in
 * the same order: `attachments` with durable refs only (no bytes) and
 * `images` with `{data, mimeType, name}`. The runtime contract reads bytes
 * from `attachments[].data`, so the sidecar must merge the two fields
 * before forwarding — for both `agent.steerSubagent` and
 * `agent.continueSubagent`, which share `resolveSubagentInputAttachments`.
 * An attachment that already carries `data` (headless direct call) is
 * never overwritten, and with no `images` field attachments pass through.
 */
import { describe, expect, it } from "vitest";
import { parseChildInputImages } from "./delegation-user-input.js";
import { resolveSubagentInputAttachments } from "./sidecar-subagent-input.js";

const refAttachment = {
  path: "attachments/blob1",
  name: "shot.png",
  kind: "image" as const,
  mimeType: "image/png",
  size: 68,
};

describe("resolveSubagentInputAttachments (sidecar steer/continue boundary)", () => {
  it("steer: fills attachments[].data from the ordinal images entry", () => {
    const out = resolveSubagentInputAttachments({
      attachments: [refAttachment],
      images: [{ data: "iVBORw0KGgo=", mimeType: "image/png", name: "shot.png" }],
    });
    expect(out).toEqual([{ ...refAttachment, data: "iVBORw0KGgo=" }]);
    // The runtime parser now sees a valid image block.
    expect(parseChildInputImages(out)).toEqual([
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ]);
  });

  it("continue: fills attachments[].data from the ordinal images entry (multi-image order preserved)", () => {
    const second = { ...refAttachment, path: "attachments/blob2", name: "b.jpg", mimeType: "image/jpeg" };
    const out = resolveSubagentInputAttachments({
      attachments: [refAttachment, second],
      images: [
        { data: "AAAA", mimeType: "image/png", name: "shot.png" },
        { data: "BBBB", mimeType: "image/jpeg", name: "b.jpg" },
      ],
    });
    expect(out?.map((a) => a.data)).toEqual(["AAAA", "BBBB"]);
    expect(parseChildInputImages(out)).toHaveLength(2);
  });

  it("does not overwrite an attachment that already carries data", () => {
    const withData = { ...refAttachment, data: "EXISTING" };
    const out = resolveSubagentInputAttachments({
      attachments: [withData],
      images: [{ data: "REPLACEMENT", mimeType: "image/png", name: "shot.png" }],
    });
    expect(out).toEqual([withData]);
  });

  it("passes attachments through unchanged when images is absent (headless shape)", () => {
    const withData = { ...refAttachment, data: "EXISTING" };
    expect(resolveSubagentInputAttachments({ attachments: [withData] })).toEqual([withData]);
    expect(resolveSubagentInputAttachments({ attachments: [refAttachment] })).toEqual([refAttachment]);
  });

  it("returns undefined when no attachment array is on the wire", () => {
    expect(resolveSubagentInputAttachments({})).toBeUndefined();
    expect(resolveSubagentInputAttachments({ images: [{ data: "AAAA" }] })).toBeUndefined();
  });

  it("fills a missing mimeType from images but leaves runtime validation downstream", () => {
    const { mimeType: _drop, ...noMime } = refAttachment;
    const out = resolveSubagentInputAttachments({
      attachments: [noMime],
      images: [{ data: "AAAA", mimeType: "image/png", name: "shot.png" }],
    });
    expect(out?.[0].mimeType).toBe("image/png");
    // Non-image mime from the wire still reaches the runtime parser, which drops it.
    const bad = resolveSubagentInputAttachments({
      attachments: [{ ...refAttachment, data: "AAAA", mimeType: "text/plain" }],
      images: [{ data: "BBBB", mimeType: "image/png", name: "shot.png" }],
    });
    expect(bad?.[0].data).toBe("AAAA");
    expect(parseChildInputImages(bad)).toEqual([]);
  });
});
