import assert from "node:assert/strict";
import test from "node:test";
import { loadRecentModels, rememberModelInList, saveRecentModels } from "../src/lib/recent-models.ts";
import { availableRecentModels, inheritedSessionModelBinding, pinnedSessionModelBinding } from "../src/lib/session-model.ts";

const ref = (providerId, modelId, modelSelectionSource) => ({
  providerId,
  modelId,
  ...(modelSelectionSource ? { modelSelectionSource } : {}),
});
const providers = [
  { id: "a", enabled: true, authKind: "none", models: [{ id: "one" }, { id: "two" }, { id: "image" }] },
  { id: "b", enabled: true, authKind: "api_key", hasSecret: true, models: [{ id: "one" }] },
];
const settings = { defaultProviderId: "a", defaultModelId: "one", imageGenerationModels: [ref("a", "image")] };

test("recent selection restores after reload and deduplicates exact provider/model pairs", () => {
  const old = globalThis.localStorage;
  const data = new Map();
  globalThis.localStorage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  try {
    let list = [];
    for (const model of [ref("a", "one"), ref("b", "one"), ref("a", "two"), ref("a", "ONE")]) {
      list = rememberModelInList(list, model);
    }
    saveRecentModels(list);
    const restored = loadRecentModels();
    assert.deepEqual(restored, [ref("a", "ONE"), ref("a", "two"), ref("b", "one")]);
    assert.deepEqual(inheritedSessionModelBinding({ providers, settings, recentModels: restored }), ref("a", "ONE", "default"));
  } finally { globalThis.localStorage = old; }
});

test("new chat inherits recent available model and existing chats retain their own binding", () => {
  const recentModels = [ref("b", "one"), ref("a", "two")];
  assert.deepEqual(inheritedSessionModelBinding({ providers, settings, recentModels }), ref("b", "one", "default"));
  assert.deepEqual(inheritedSessionModelBinding({ providers, settings, recentModels, draft: ref("a", "two") }), ref("a", "two"));
  assert.deepEqual(pinnedSessionModelBinding({ providers, settings, recentModels, session: ref("a", "one") }), ref("a", "one"));
});

test("deleted, disabled, unauthenticated and image models are skipped before inheritance", () => {
  const recentModels = [ref("missing", "one"), ref("a", "removed"), ref("a", "image"), ref("b", "one"), ref("a", "two")];
  for (const unavailable of [{ enabled: false }, { hasSecret: false }]) {
    const current = [providers[0], { ...providers[1], ...unavailable }];
    assert.deepEqual(availableRecentModels(recentModels, current, settings), [ref("a", "two")]);
    assert.deepEqual(inheritedSessionModelBinding({ providers: current, settings, recentModels }), ref("a", "two", "default"));
  }
});

test("first run preserves a valid legacy selection, otherwise selects a runnable chat model", () => {
  assert.deepEqual(inheritedSessionModelBinding({ providers, settings }), ref("a", "one", "default"));
  assert.deepEqual(inheritedSessionModelBinding({ providers, settings: { defaultProviderId: "missing", defaultModelId: "gone" } }), ref("a", "one", "default"));
  assert.deepEqual(inheritedSessionModelBinding({ providers: [] }), {});
  assert.deepEqual(inheritedSessionModelBinding({ providers, recentModels: [ref("a", "image")],
    settings: { ...settings, imageGenerationModels: [], imageGeneration: ref("a", "image") },
  }), ref("a", "one", "default"));
  assert.deepEqual(inheritedSessionModelBinding({ providers, settings, draft: { providerId: "b" } }), ref("b", "one", "default"));
});

test("explicit draft sources survive inheritance while environment fill is marked default", () => {
  const recentModels = [ref("b", "one")];
  // A complete draft the user picked in the Composer keeps its "user"
  // origin, and an agent pin keeps "agent": neither is rewritten to the
  // environment fill merely because a recent model exists.
  assert.deepEqual(
    inheritedSessionModelBinding({ providers, settings, recentModels, draft: ref("a", "two", "user") }),
    ref("a", "two", "user"),
  );
  assert.deepEqual(
    inheritedSessionModelBinding({ providers, settings, recentModels, draft: ref("a", "two", "agent") }),
    ref("a", "two", "agent"),
  );
  // A complete draft with no recorded origin stays origin-less.
  assert.deepEqual(
    inheritedSessionModelBinding({ providers, settings, recentModels, draft: ref("a", "two") }),
    ref("a", "two"),
  );
  // Anything filled below a complete draft — recent, legacy, or first
  // runnable — is the environment's doing and says so.
  assert.deepEqual(
    inheritedSessionModelBinding({ providers, settings, recentModels }),
    ref("b", "one", "default"),
  );
  assert.deepEqual(
    inheritedSessionModelBinding({ providers, settings, recentModels, draft: { providerId: "a" } }),
    ref("a", "one", "default"),
  );
});

test("corrupt local preferences are ignored and history remains bounded", () => {
  const old = globalThis.localStorage;
  try {
    globalThis.localStorage = { getItem: () => '{broken' };
    assert.deepEqual(loadRecentModels(), []);
    globalThis.localStorage = { getItem: () => JSON.stringify([null, {}, ref("a", "one"), ref("a", "one"), ref("", "two")]) };
    assert.deepEqual(loadRecentModels(), [ref("a", "one")]);
    let history = [];
    for (let i = 0; i < 30; i++) history = rememberModelInList(history, ref("a", String(i)));
    assert.equal(history.length, 20);
    assert.equal(history[0].modelId, "29");
  } finally { globalThis.localStorage = old; }
});
