/**
 * Primary-agent error wording (F6).
 *
 * The host reports a failed registry operation as `PRIMARY_AGENT_INVALID:
 * <reason>`; the toast must never show that prefix or its English reason. The
 * mappings are driven here by the reason strings the host actually emits, read
 * from the Rust registry, and each answer is checked against the real en and
 * zh-CN catalogs.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { en, flattenCatalog, zhCN } from "@pi-desktop/i18n";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { primaryAgentErrorMessage } = await import(
  "../src/components/settings/primary-agent-errors.ts"
);

const english = flattenCatalog(en);
const chinese = flattenCatalog(zhCN);

/** A translator over a real catalog, keyed like i18next with `{{name}}`. */
const translator =
  (flat) =>
  (key, values = {}) => {
    const template = flat[key];
    if (typeof template !== "string") throw new Error(`missing catalog key ${key}`);
    return template.replace(/{{\s*([^},\s]+)[^}]*}}/g, (_, name) => String(values[name] ?? ""));
  };
const tEn = translator(english);
const tZh = translator(chinese);

/**
 * `PRIMARY_AGENT_INVALID: …` reason strings, as the host writes them. The
 * registry is split across the module file and its `user_primary_agents/`
 * submodules, so every writer is read: a reason that appears only in a
 * submodule must still be mapped.
 */
const registryDir = join(here, "../../../crates/host-core/src");
const registrySource = [
  readFileSync(join(registryDir, "user_primary_agents.rs"), "utf8"),
  ...readdirSync(join(registryDir, "user_primary_agents"))
    .filter((name) => name.endsWith(".rs"))
    .map((name) =>
      readFileSync(join(registryDir, "user_primary_agents", name), "utf8"),
    ),
].join("\n");
const hostReasons = [
  ...registrySource.matchAll(/PRIMARY_AGENT_INVALID: ((?:[^"\\]|\\.)*)/g),
]
  .map((match) =>
    match[1]
      .replace(/\\"/g, '"')
      .replace(/\{id\}\.md|\{next_id\}\.md|\{\}\.md/g, "reviewer.md"),
  )
  .filter((reason, index, all) => all.indexOf(reason) === index);

test("the host registry exposes the internal reasons this module maps", () => {
  assert.ok(hostReasons.length >= 10, `found ${hostReasons.length} host reasons`);
  for (const needle of [
    "prompt is required",
    "projectPath is required",
    "document exceeds",
    "at most",
    "already exists",
    "is not usable",
  ]) {
    assert.ok(
      hostReasons.some((reason) => reason.includes(needle)),
      `host no longer emits a reason containing "${needle}": ${hostReasons.join(" | ")}`,
    );
  }
});

test("no host reason reaches the toast as internal text, in either locale", () => {
  for (const reason of hostReasons) {
    for (const [locale, t] of [["en", tEn], ["zh-CN", tZh]]) {
      const message = primaryAgentErrorMessage(
        new Error(`PRIMARY_AGENT_INVALID: ${reason}`),
        t,
      );
      assert.ok(message.trim(), `${locale}: ${reason} produced empty copy`);
      assert.doesNotMatch(message, /PRIMARY_AGENT_INVALID/, `${locale}: ${reason}`);
      assert.doesNotMatch(
        message,
        /^(prompt is required|projectPath|document exceeds|at most)/i,
        `${locale}: ${reason} surfaced the raw reason`,
      );
    }
  }
});

test("every mapped host reason is translated, not echoed in English", () => {
  for (const reason of hostReasons) {
    const englishMessage = primaryAgentErrorMessage(
      new Error(`PRIMARY_AGENT_INVALID: ${reason}`),
      tEn,
    );
    const chineseMessage = primaryAgentErrorMessage(
      new Error(`PRIMARY_AGENT_INVALID: ${reason}`),
      tZh,
    );
    assert.notEqual(chineseMessage, englishMessage, `${reason} fell back to English`);
  }
});

test("the known host reasons map to the specific catalog sentence", () => {
  const cases = [
    ["at most 64 primary agents", "No more agents can be added."],
    ["prompt is required", "Enter a persona prompt."],
    ["projectPath is required", "Open a project before saving a project agent."],
    ["project scope needs projectPath", "Open a project before saving a project agent."],
    ["document exceeds 32768 bytes", "The persona prompt is too long."],
    ["created agent was not found", "This agent no longer exists."],
    ["id is required", "Enter a name for this agent."],
    ["a name or id is required", "Enter a name for this agent."],
    ["no free id for this primary agent name", "Enter a name for this agent."],
    [
      "id \"Reviewer!\" is not usable; primary agent ids use lowercase ASCII letters, digits, and hyphens",
      "Enter a name for this agent.",
    ],
    [
      "id \"plan\" is a legacy session mode and always means the builtin default instance; choose another id",
      "Enter a name for this agent.",
    ],
  ];
  for (const [reason, expected] of cases) {
    assert.equal(
      primaryAgentErrorMessage(new Error(`PRIMARY_AGENT_INVALID: ${reason}`), tEn),
      expected,
      reason,
    );
  }
});

test("a duplicate names the agent when the host supplies one and stays specific otherwise", () => {
  assert.equal(
    primaryAgentErrorMessage(
      new Error('PRIMARY_AGENT_INVALID: a primary agent with id "reviewer" already exists in this scope'),
      tEn,
    ),
    "An agent named reviewer already exists.",
  );
  assert.equal(
    primaryAgentErrorMessage(
      new Error('PRIMARY_AGENT_INVALID: a primary agent with name "Code reviewer" already exists'),
      tEn,
    ),
    "An agent named Code reviewer already exists.",
  );
  // No extractable name: still a duplicate, never a "try again" sentence.
  assert.equal(
    primaryAgentErrorMessage(
      new Error("PRIMARY_AGENT_INVALID: reviewer.md already exists"),
      tEn,
    ),
    "An agent with that name already exists.",
  );
  assert.equal(
    primaryAgentErrorMessage(
      new Error('PRIMARY_AGENT_INVALID: a primary agent with id "reviewer" already exists in this scope'),
      tZh,
    ),
    "已存在名为 reviewer 的智能体。",
  );
});

test("an unrecognized or unrelated failure becomes the localized generic sentence", () => {
  for (const error of [
    new Error("PRIMARY_AGENT_INVALID: unknown scope \\\"x\\\""),
    new Error("PRIMARY_AGENT_INVALID: stored path has no parent"),
    new Error(
      'PRIMARY_AGENT_INVALID: primary agent ids are fixed at creation; "a" cannot rename "b"',
    ),
    new Error(
      'PRIMARY_AGENT_INVALID: name ">" is a block scalar indicator and cannot be stored as a frontmatter value',
    ),
    new Error("host unavailable"),
    new Error(""),
    "PRIMARY_AGENT_INVALID: something new",
    42,
    null,
  ]) {
    assert.equal(primaryAgentErrorMessage(error, tEn), "Could not change this agent. Try again.");
    assert.equal(primaryAgentErrorMessage(error, tZh), "无法修改该智能体，请重试。");
  }
});
