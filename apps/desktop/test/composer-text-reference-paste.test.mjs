import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  MAX_TEXT_REFERENCE_PATHS,
  filePathsToVerify,
  planTextReferencePaste,
  textReferenceMentions,
} = await import("../src/features/chat/composer/reference-paste.ts");
const { allocateChipTokens, placeComposerPaste } = await import(
  "../src/features/chat/composer/clipboard.ts"
);
const { promptAttachmentsFromDraft } = await import(
  "../src/stores/helpers/store-helpers.ts"
);
const { formatSessionLink, serializeInlineComposerFileReferences } = await import(
  "@pi-desktop/shared"
);

const SESSION = "draft-a";
const sessionName = (id) => `Session · ${id.slice(0, 8)}`;

/** Every file path the text names, as if the host had confirmed each one. */
function allFilePathsVerified(mentions) {
  return new Set(filePathsToVerify(mentions));
}

/** Parse, plan, and place one paste the way the Composer does. */
function place(text, verifiedPaths) {
  const mentions = textReferenceMentions(text);
  const plan = planTextReferencePaste(text, mentions, {
    verifiedPaths: verifiedPaths ?? allFilePathsVerified(mentions),
    sessionName,
  });
  const tokens = allocateChipTokens(plan.referenceCount, "", []);
  const placed = placeComposerPaste(plan, tokens, SESSION);
  return { mentions, plan, ...placed };
}

/** The outgoing text one placed draft produces, with chips as tokens. */
function serialize(placed) {
  return serializeInlineComposerFileReferences(placed.inserted, placed.references);
}

/** The draft text a paste leaves when nothing becomes a chip. */
function bufferText(plan) {
  return plan.parts.map((part) => ("text" in part ? part.text : "")).join("");
}

test("a confirmed @path becomes the chip its canonical text stands for", () => {
  const text = "check @src/paste-target.ts and @docs/missing.ts done";
  const mentions = textReferenceMentions(text);
  assert.equal(mentions.length, 2);
  assert.deepEqual(
    filePathsToVerify(mentions),
    ["src/paste-target.ts", "docs/missing.ts"],
  );

  const confirmed = new Set(["src/paste-target.ts"]);
  const placed = place(text, confirmed);
  assert.equal(placed.plan.referenceCount, 1);
  assert.equal(placed.references.length, 1);
  assert.equal(placed.references[0].kind, "file");
  assert.equal(placed.references[0].path, "src/paste-target.ts");
  assert.equal(placed.references[0].name, "paste-target.ts");
  // The chip stands exactly where the token stood; the unconfirmed path keeps
  // its own characters in the buffer around it.
  assert.equal(bufferText(placed.plan), "check  and @docs/missing.ts done");
  assert.equal(
    placed.inserted.length,
    "check ".length + 1 + " and @docs/missing.ts done".length,
  );
  assert.equal(serialize(placed), text);
});
test("an unconfirmed path keeps exactly the characters it was pasted with", () => {
  const text = "check @docs/missing.ts done";
  const placed = place(text, new Set());
  assert.equal(placed.plan.referenceCount, 0);
  assert.equal(placed.references.length, 0);
  assert.equal(bufferText(placed.plan), text);
});

test("a confirmed quoted path keeps its whitespace and its canonical spelling", () => {
  const text = 'Paste @"docs/spaced name.md" here';
  const placed = place(text);
  assert.equal(placed.references.length, 1);
  assert.equal(placed.references[0].path, "docs/spaced name.md");
  assert.equal(placed.references[0].name, "spaced name.md");
  assert.equal(serialize(placed), text);
});

test("a positioned @path and an email-like mention stay text", () => {
  const text = "see @src/a.ts:42 and write user@example.com, not @src/a.ts";
  const mentions = textReferenceMentions(text);
  assert.deepEqual(
    mentions.map((mention) => mention.path),
    ["src/a.ts"],
  );
  const placed = place(text);
  assert.equal(placed.plan.referenceCount, 1);
  assert.equal(
    bufferText(placed.plan).includes("@src/a.ts:42"),
    true,
    "the positioned token is still the text it was",
  );
  assert.equal(serialize(placed), "see @src/a.ts:42 and write user@example.com, not @src/a.ts");
});

test("a repeated path becomes a chip in each place it appears", () => {
  const text = "@src/a.ts then again @src/a.ts";
  const placed = place(text);
  assert.equal(placed.plan.referenceCount, 2);
  assert.equal(placed.references.length, 2);
  for (const reference of placed.references) assert.equal(reference.path, "src/a.ts");
  assert.equal(serialize(placed), text);
});

test("surrounding whitespace, newlines, and order survive the paste", () => {
  const text = "before  @src/a.ts\n\nmiddle\t@src/b.ts  after";
  const placed = place(text);
  assert.equal(placed.plan.referenceCount, 2);
  assert.deepEqual(
    placed.references.map((reference) => reference.path),
    ["src/a.ts", "src/b.ts"],
  );
  // Two spaces, the blank line, and the tab are the pasted text's own.
  const buffered = bufferText(placed.plan);
  assert.equal(buffered.startsWith("before  "), true);
  assert.equal(buffered.includes("\n\nmiddle\t"), true);
  assert.equal(buffered.endsWith("  after"), true);
  assert.equal(serialize(placed), text);
});

test("a session link becomes its conversation chip and keeps the link text", () => {
  const link = formatSessionLink(SESSION);
  const text = `compare ${link} with @src/a.ts`;
  const placed = place(text);
  assert.equal(placed.plan.referenceCount, 2);
  const [session, file] = placed.references;
  assert.equal(session.kind, "session");
  assert.equal(session.path, SESSION);
  assert.equal(session.name, sessionName(SESSION));
  assert.equal(file.kind, "file");
  assert.deepEqual(
    placed.references.map((reference) => reference.kind),
    ["session", "file"],
  );
  assert.equal(serialize(placed), text);
});

test("a remote session id is not a link and stays text", () => {
  const text = `compare pi-desktop://session/remote:${SESSION} now`;
  const placed = place(text);
  assert.equal(placed.plan.referenceCount, 0);
  assert.equal(bufferText(placed.plan), text);
});

test("a confirmed image path is a text reference, never an attachment", () => {
  const text = "look at @/abs/photo.png";
  const placed = place(text);
  assert.equal(placed.references.length, 1);
  assert.equal(placed.references[0].kind, "file");
  assert.equal(placed.references[0].mimeType, undefined);
  assert.deepEqual(promptAttachmentsFromDraft(placed.references), []);
  assert.equal(serialize(placed), text);
});

test("placement stages no attachment for any reference it creates", () => {
  const text = `open @src/a.ts and @"docs/spaced name.md" then ${formatSessionLink(SESSION)}`;
  const placed = place(text);
  assert.equal(placed.references.length, 3);
  assert.deepEqual(promptAttachmentsFromDraft(placed.references), []);
  assert.equal(serialize(placed), text);
});

test("one lookup per distinct path, bounded in count", () => {
  const paths = Array.from({ length: 40 }, (_, index) => `src/f${index}.ts`);
  const text = paths.map((path) => `@${path}`).join(" ");
  const repeats = `@src/f0.ts and @src/f0.ts and @src/f1.ts`;
  assert.deepEqual(filePathsToVerify(textReferenceMentions(repeats)), [
    "src/f0.ts",
    "src/f1.ts",
  ]);
  const pending = filePathsToVerify(textReferenceMentions(text));
  assert.equal(pending.length, MAX_TEXT_REFERENCE_PATHS);
  assert.deepEqual(pending, paths.slice(0, MAX_TEXT_REFERENCE_PATHS));
});

test("a reference past the lookup bound stays text", () => {
  const paths = Array.from({ length: 40 }, (_, index) => `src/f${index}.ts`);
  const text = paths.map((path) => `@${path}`).join(" ");
  const placed = place(text);
  assert.equal(placed.plan.referenceCount, MAX_TEXT_REFERENCE_PATHS);
  assert.equal(serialize(placed).includes("@src/f39.ts"), true);
});

test("adjacent chips keep the pasted characters; only the send path separates them", () => {
  const text = '@"docs/a b.ts"@"docs/c d.ts"';
  const placed = place(text);
  assert.equal(placed.plan.referenceCount, 2);
  // The draft holds the two chips back to back, exactly as pasted: the planner
  // invents no whitespace between a chip and its neighbour.
  assert.equal(bufferText(placed.plan), "");
  assert.equal(
    placed.inserted.length,
    2,
    "the draft must hold the two chips with nothing between them",
  );
  // The canonical send path is what separates them, so the outgoing text never
  // reads as one path; it is the existing serializer, not the paste, adding it.
  const outgoing = serialize(placed);
  assert.equal(outgoing, '@"docs/a b.ts" @"docs/c d.ts"');
  // The separated text round-trips to the same two chips in the same order.
  const again = place(outgoing);
  assert.equal(again.plan.referenceCount, 2);
  assert.deepEqual(
    again.references.map((reference) => reference.path),
    ["docs/a b.ts", "docs/c d.ts"],
  );
  assert.equal(serialize(again), outgoing);
});

test("a quoted reference followed by punctuation keeps that punctuation in the draft", () => {
  const quotedComma = 'open @"docs/spaced name.md", then stop';
  const placed = place(quotedComma);
  assert.equal(placed.references.length, 1);
  // The comma is the pasted text's own and sits immediately after the chip.
  assert.deepEqual(placed.plan.parts.slice(2), [{ text: ", then stop" }]);
  // The draft text is the pasted text with the chip's sentinel where the token
  // was, so the characters around the chip are untouched.
  assert.equal(bufferText(placed.plan), "open , then stop");
  // The draft the user sees is the pasted text with a chip where the token was;
  // the canonical serializer still separates the reference it sends.
  assert.equal(serialize(placed), 'open @"docs/spaced name.md" , then stop');
});

test("a quoted reference followed by CJK text keeps that text in the draft", () => {
  const quotedCjk = '看@"docs/spaced name.md"，然后继续';
  const placed = place(quotedCjk);
  assert.equal(placed.references.length, 1);
  assert.deepEqual(placed.plan.parts.slice(2), [{ text: "，然后继续" }]);
  assert.equal(bufferText(placed.plan), "看，然后继续");
  // Same rule as the comma: the draft keeps the punctuation, and the existing
  // serializer separates the outgoing reference from a non-whitespace character.
  assert.equal(serialize(placed), '看@"docs/spaced name.md" ，然后继续');
});

test("an unquoted trailing comma belongs to the token, so it never splits a path", () => {
  const unquoted = "see @src/a.ts, then stop";
  const mentions = textReferenceMentions(unquoted);
  // The `@` grammar reads the comma as part of the path, exactly as a sent
  // message already does, so only the whole spelling can be verified.
  assert.deepEqual(mentions.map((mention) => mention.path), ["src/a.ts,"]);
  const unconfirmed = place(unquoted, new Set());
  assert.equal(unconfirmed.plan.referenceCount, 0);
  assert.equal(bufferText(unconfirmed.plan), unquoted);
  // A host that did confirm a path spelled with a comma keeps that path whole.
  const confirmed = place(unquoted, new Set(["src/a.ts,"]));
  assert.equal(confirmed.plan.referenceCount, 1);
  assert.equal(confirmed.references[0].path, "src/a.ts,");
});

test("a verified app-staged paste keeps its path and shows the clipboard leaf", () => {
  const canonical = `/scratch/draft-a/pasted/pasted-0f0e0d0c-0b0a-4908-8706-050403020100-Image_2024.png`;
  const text = `look at @${canonical}`;
  const mentions = textReferenceMentions(text);
  const plan = planTextReferencePaste(text, mentions, {
    verifiedPaths: new Set([canonical]),
    displayNames: new Map([[canonical, "Image_2024.png"]]),
    sessionName,
  });
  const placed = placeComposerPaste(plan, allocateChipTokens(plan.referenceCount, "", []), SESSION);
  assert.equal(placed.references.length, 1);
  // Only the visible label changes: the reference still carries the canonical
  // path, re-serializes to the pasted text, and stages no attachment.
  assert.equal(placed.references[0].path, canonical);
  assert.equal(placed.references[0].name, "Image_2024.png");
  assert.equal(serialize(placed), text);
  assert.deepEqual(promptAttachmentsFromDraft(placed.references), []);
});

test("without host-proven display names a paste-looking leaf is not rewritten", () => {
  const canonical = `/scratch/draft-a/pasted/pasted-0f0e0d0c-0b0a-4908-8706-050403020100-Image_2024.png`;
  const text = `look at @${canonical}`;
  const placed = place(text);
  assert.equal(placed.references[0].path, canonical);
  assert.equal(placed.references[0].name, "pasted-0f0e0d0c-0b0a-4908-8706-050403020100-Image_2024.png");
  assert.equal(serialize(placed), text);
});
