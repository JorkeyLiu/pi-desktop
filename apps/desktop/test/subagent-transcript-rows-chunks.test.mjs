/**
 * Flat keyed rows must keep their mounted identity across list edits.
 *
 * The delegate panel receives a freshly built unit list on every streamed
 * frame. Rendering it as a flat `units.map` recreates one React element per
 * mounted row per frame; grouping rows into chunks (any alignment) regroups
 * and remounts unchanged rows whenever a row appends or prepends, losing
 * local component state. The container instead resolves each row through a
 * per-instance cache keyed by the row's stable key: a hit requires the very
 * same unit object, handoff ordinal, and running flag, and hands back the
 * exact element object React mounted last commit. Identical element object +
 * identical key is React's own identity contract — the fiber (and its local
 * state) is reused, not remounted — so these cases pin identity across
 * prepend, append, insert, and delete, plus exact invalidation on change.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { createSubagentRowElementCache, stabilizeSubagentTranscriptUnits } = await import(
  "../src/lib/subagent-hydration.ts"
);

const AT = "2026-10-13T00:00:00.000Z";
const message = (id, content, extra = {}) => ({
  id,
  role: "assistant",
  content,
  createdAt: AT,
  status: "complete",
  ...extra,
});
const unit = (messageObject) => ({
  kind: "assistant",
  key: `assistant-${messageObject.id}`,
  messageId: messageObject.id,
  message: messageObject,
});
const ordinalsOf = (units) => new Map(units.map((value) => [value.messageId, 1]));

/** Resolve one rendered list, as the container does per commit. */
function resolveAll(cache, units, ordinals, running) {
  const elements = units.map((value) =>
    cache.resolve(value.key, value, ordinals.get(value.messageId), running, () =>
      createElement("div", { key: value.key }, value.message.content),
    ),
  );
  cache.commit();
  return elements;
}

test("unchanged rows reuse the identical element; changed rows do not", () => {
  const rows = Array.from({ length: 5 }, (_, index) =>
    unit(message(`row-${index}`, `content ${index}`)),
  );
  const cache = createSubagentRowElementCache();

  const first = resolveAll(cache, rows, ordinalsOf(rows), true);
  // Stabilized rebuild + fresh ordinals map with the same values: all reused.
  const stabilized = stabilizeSubagentTranscriptUnits(rows, [...rows]);
  const second = resolveAll(cache, stabilized, ordinalsOf(stabilized), true);
  assert.ok(second.every((value, index) => value === first[index]));

  // A changed tail unit gets a fresh element; the rest stay identical.
  const tailAfter = unit(message("row-4", "content 4 updated"));
  const withTail = stabilizeSubagentTranscriptUnits(stabilized, [
    ...stabilized.slice(0, 4),
    tailAfter,
  ]);
  const third = resolveAll(cache, withTail, ordinalsOf(withTail), true);
  assert.ok(third.slice(0, 4).every((value, index) => value === first[index]));
  assert.notEqual(third[4], first[4]);

  // A running flip invalidates every row (thinking rows stream on it).
  const fourth = resolveAll(cache, withTail, ordinalsOf(withTail), false);
  assert.ok(fourth.every((value, index) => value !== third[index]));

  // An ordinal change invalidates exactly that row.
  const ordinals2 = ordinalsOf(withTail);
  ordinals2.set("row-2", 9);
  const fifth = resolveAll(cache, withTail, ordinals2, false);
  assert.ok(fifth.every((value, index) => index === 2 || value === fourth[index]));
  assert.notEqual(fifth[2], fourth[2]);
});

test("row identity survives prepend, append, insert, and delete", () => {
  const a = unit(message("a", "A"));
  const b = unit(message("b", "B"));
  const c = unit(message("c", "C"));
  const d = unit(message("d", "D"));
  const e = unit(message("e", "E"));
  const cache = createSubagentRowElementCache();

  const base = resolveAll(cache, [a, b, c], ordinalsOf([a, b, c]), true);

  // Prepend e, insert... append d: a/b/c keep their exact element objects.
  const grownList = [e, a, b, c, d];
  const grown = resolveAll(cache, grownList, ordinalsOf(grownList), true);
  assert.equal(grown[1], base[0]);
  assert.equal(grown[2], base[1]);
  assert.equal(grown[3], base[2]);

  // Delete b: a and c keep theirs, and the cache drops the departed keys.
  const shrunkList = [e, a, c, d];
  const shrunk = resolveAll(cache, shrunkList, ordinalsOf(shrunkList), true);
  assert.equal(shrunk[1], base[0]);
  assert.equal(shrunk[2], base[2]);
  assert.equal(cache.size(), shrunkList.length);
});

test("the rows container renders flat keyed elements through the cache", () => {
  const source = readFileSync(
    join(here, "../src/features/chat/transcript/SubagentTranscriptRows.tsx"),
    "utf8",
  );
  assert.doesNotMatch(source, /SubagentTranscriptChunk/, "no chunk parents");
  assert.doesNotMatch(source, /subagentTranscriptChunks/, "no chunking of the flat list");
  assert.match(
    source,
    /createSubagentRowElementCache/,
    "rows must reuse elements through the per-instance cache",
  );
  assert.match(source, /units\.flatMap\(/, "rows stay a flat keyed list in transcript order");
  assert.match(
    source,
    /const anchored = runtimeHandoffs\?\.get\(unit\.messageId\) \?\? \[\];[\s\S]*?return \[\.\.\.\(row \? \[row\] : \[\]\), \.\.\.runtimeRows\];[\s\S]*?elementCache\.commit\(\);/,
    "a runtime handoff renders as an anchored sibling immediately after its unit (when the unit itself renders), inside the same flat list",
  );
  assert.match(source, /key=\{unit\.key\}/, "each row keeps its stable key");
  assert.match(source, /key=\{`runtime-handoff:\$\{view\.key\}`\}/, "each anchored handoff keeps its stable key");
});
