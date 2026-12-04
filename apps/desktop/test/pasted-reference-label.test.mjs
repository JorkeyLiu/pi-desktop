import assert from "node:assert/strict";
import test from "node:test";
import { stagedPasteDisplayName } from "../src/lib/pasted-reference-label.ts";

const UUID = "0f0e0d0c-0b0a-4908-8706-050403020100";

const scratchPaste = (relativePath) => ({
  root: "scratch",
  sessionScratch: true,
  relativePath,
});

test("an app-staged paste shows the clipboard leaf it was saved from", () => {
  assert.equal(
    stagedPasteDisplayName(scratchPaste(`pasted/pasted-${UUID}-Image_2024.10.05.png`)),
    "Image_2024.10.05.png",
  );
  assert.equal(
    stagedPasteDisplayName(scratchPaste(`pasted/text/pasted-${UUID}-pasted-text-1a2b3c4d.txt`)),
    "pasted-text-1a2b3c4d.txt",
  );
});

test("a name that only looks like a paste is never stripped", () => {
  const lookalike = `pasted-${UUID}-photo.png`;
  // A project/user file, even one with the exact staged-name shape.
  assert.equal(
    stagedPasteDisplayName({ root: "workspace", relativePath: `assets/${lookalike}` }),
    null,
  );
  // Scratch, but not the composer's paste directory.
  assert.equal(stagedPasteDisplayName(scratchPaste(`artifact/${lookalike}`)), null);
  // The paste directory, but not this session's own scratch root.
  assert.equal(
    stagedPasteDisplayName({ root: "scratch", relativePath: `other-session/pasted/${lookalike}` }),
    null,
  );
  // The right directory, but not the staging prefix.
  assert.equal(stagedPasteDisplayName(scratchPaste("pasted/photo.png")), null);
  assert.equal(
    stagedPasteDisplayName(scratchPaste("pasted/pasted-not-a-uuid-photo.png")),
    null,
  );
  // An extra directory under pasted/ is not where the composer stages files.
  assert.equal(
    stagedPasteDisplayName(scratchPaste(`pasted/nested/pasted-${UUID}-photo.png`)),
    null,
  );
  assert.equal(stagedPasteDisplayName(null), null);
});
