import assert from "node:assert/strict";
import test from "node:test";
import {
  inheritedSessionModelBinding,
  lastUsedSessionModel,
  pinnedSessionModelBinding,
  sessionNeedsModelPin,
} from "../src/lib/session-model.ts";

const providers = [
  {
    id: "openai",
    defaultModelId: "gpt-4.1",
    models: [{ id: "gpt-4.1" }, { id: "gpt-4.1-mini" }],
  },
  {
    id: "anthropic",
    defaultModelId: "claude-sonnet",
    models: [{ id: "claude-sonnet" }],
  },
];

test("new sessions snapshot the app default provider and model", () => {
  assert.deepEqual(
    inheritedSessionModelBinding({
      draft: null,
      settings: { defaultProviderId: "openai", defaultModelId: "gpt-4.1-mini" },
      providers,
    }),
    { providerId: "openai", modelId: "gpt-4.1-mini", modelSelectionSource: "default" },
  );
});

test("an explicit composer draft wins over the app default", () => {
  assert.deepEqual(
    inheritedSessionModelBinding({
      draft: { providerId: "anthropic", modelId: "claude-sonnet" },
      settings: { defaultProviderId: "openai", defaultModelId: "gpt-4.1-mini" },
      providers,
    }),
    { providerId: "anthropic", modelId: "claude-sonnet" },
  );
});

test("changing the app default later does not rewrite a pinned session", () => {
  const created = inheritedSessionModelBinding({
    draft: null,
    settings: { defaultProviderId: "openai", defaultModelId: "gpt-4.1" },
    providers,
  });
  const laterDefault = inheritedSessionModelBinding({
    draft: null,
    settings: { defaultProviderId: "anthropic", defaultModelId: "claude-sonnet" },
    providers,
  });
  const withSource = { modelSelectionSource: "default" };
  assert.deepEqual(created, { providerId: "openai", modelId: "gpt-4.1", ...withSource });
  assert.deepEqual(laterDefault, { providerId: "anthropic", modelId: "claude-sonnet", ...withSource });
  assert.notDeepEqual(created, laterDefault);
});

test("unpinned desktop sessions need a durable model pin", () => {
  assert.equal(sessionNeedsModelPin({}), true);
  assert.equal(sessionNeedsModelPin({ providerId: "openai" }), true);
  assert.equal(sessionNeedsModelPin({ modelId: "gpt-4.1" }), true);
  assert.equal(
    sessionNeedsModelPin({ providerId: "openai", modelId: "gpt-4.1" }),
    false,
  );
  assert.equal(
    sessionNeedsModelPin({ source: "pi-native", providerId: "openai" }),
    false,
  );
  assert.equal(
    sessionNeedsModelPin({ source: "remote", modelId: "gpt-4.1" }),
    false,
  );
});

test("legacy unpinned sessions pin the last used turn before the live default", () => {
  assert.deepEqual(
    lastUsedSessionModel([
      { providerId: "openai", modelId: "gpt-4.1" },
      { providerId: "anthropic", modelId: "claude-sonnet" },
    ]),
    { providerId: "anthropic", modelId: "claude-sonnet" },
  );
  assert.deepEqual(
    pinnedSessionModelBinding({
      session: {},
      messages: [{ providerId: "anthropic", modelId: "claude-sonnet" }],
      settings: { defaultProviderId: "openai", defaultModelId: "gpt-4.1-mini" },
      providers,
    }),
    { providerId: "anthropic", modelId: "claude-sonnet" },
  );
  assert.deepEqual(
    pinnedSessionModelBinding({
      session: {},
      messages: [],
      settings: { defaultProviderId: "openai", defaultModelId: "gpt-4.1-mini" },
      providers,
    }),
    { providerId: "openai", modelId: "gpt-4.1-mini", modelSelectionSource: "default" },
  );
});

test("a complete draft keeps its own provenance; an automatic draft stays automatic", () => {
  assert.deepEqual(
    inheritedSessionModelBinding({
      draft: {
        providerId: "anthropic",
        modelId: "claude-sonnet",
        modelSelectionSource: "user",
      },
      settings: null,
      providers,
    }),
    {
      providerId: "anthropic",
      modelId: "claude-sonnet",
      modelSelectionSource: "user",
    },
  );
  assert.deepEqual(
    inheritedSessionModelBinding({
      draft: {
        providerId: "anthropic",
        modelId: "claude-sonnet",
        modelSelectionSource: "agent",
      },
      settings: null,
      providers,
    }),
    {
      providerId: "anthropic",
      modelId: "claude-sonnet",
      modelSelectionSource: "agent",
    },
  );
  const automatic = inheritedSessionModelBinding({
    draft: { providerId: "anthropic", modelId: "claude-sonnet" },
    settings: null,
    providers,
  });
  assert.equal(automatic.modelSelectionSource, undefined);
});
