import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";

/**
 * Restricted Markdown for model-authored handoff bodies.
 *
 * A handoff summary is untrusted model output, so this renderer is
 * deliberately far narrower than the chat `Markdown`: no raw HTML
 * (`rehypeRaw` is never loaded, and a tightened sanitize schema drops any
 * element outside plain prose), no external or local resources (`img`,
 * media, and embeds render as their alt text or nothing — never a load),
 * no privileged links (anchors render as inert text with no href, so a
 * `javascript:`, file, or external target cannot be followed), and no
 * Mermaid/plugin/highlighter components. Code renders as plain pre/code.
 */

const MAX_HANDOFF_MARKDOWN_CODE_UNITS = 100_000;

/** No raw-HTML elements, no media, no style/event attributes survive. */
const handoffSchema = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter(
    (tag) =>
      !["img", "picture", "source", "video", "audio", "iframe", "object", "embed", "form", "input", "button", "svg", "math"].includes(tag),
  ),
  // Default-schema attribute entries are strings or `[name, value?]`
  // tuples (e.g. className lists); normalize to the bare attribute name
  // before filtering so a tuple entry can never crash module load.
  attributes: Object.fromEntries(
    Object.entries(defaultSchema.attributes ?? {})
      .filter(([tag]) => tag !== "a" && tag !== "img")
      .map(([tag, attributes]) => {
        const names = (attributes as unknown[]).flatMap((entry) => {
          const name = typeof entry === "string" ? entry : Array.isArray(entry) ? entry[0] : undefined;
          return typeof name === "string" ? [name] : [];
        });
        return [
          tag,
          names.filter(
            (attribute) =>
              !attribute.startsWith("on") &&
              attribute !== "style" &&
              !attribute.startsWith("data-"),
          ),
        ];
      }),
  ),
};

const handoffComponents: Components = {
  // Links are inert text: no href, no click handler, no privileged target.
  a: ({ children }) => <span>{children}</span>,
  // Media never loads a resource; its alt text (or nothing) is all that stays.
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
  input: () => null,
  pre: ({ children }) => <pre>{children}</pre>,
  // Drop every extra prop (notably the hast `node`): plain code only.
  code: ({ children }) => <code>{children}</code>,
};

export const HandoffSummaryMarkdown = memo(function HandoffSummaryMarkdown({
  text,
}: {
  text: string;
}) {
  if (text.length > MAX_HANDOFF_MARKDOWN_CODE_UNITS) {
    // A pathological body falls back to inert plain text rather than a
    // parse whose cost the transcript pays in full.
    return <pre className="handoff-summary-plain">{text}</pre>;
  }
  return (
    <div className="handoff-summary-prose prose-chat">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeSanitize, handoffSchema]]}
        components={handoffComponents}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
