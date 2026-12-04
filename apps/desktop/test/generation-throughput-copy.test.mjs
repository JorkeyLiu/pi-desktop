/*
 * The reader-facing wording of the generation-speed figures.
 *
 * The main token panel keeps an ordinary label and explains the figure on
 * hover: the speed is what the client received, and the token count is a local
 * estimate. The child header states the same estimate as `Speed` with the exact
 * unit `tok/s` and no estimate marker of its own.
 *
 * The main speed row lives inside a click-opened popover, so its hover wiring
 * is asserted on the component source and the catalogs; the child metric is
 * rendered for real by `subagent-panel-chain-identity.test.mjs`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";

const here = dirname(fileURLToPath(import.meta.url));
const source = (relativePath) =>
  readFileSync(join(here, "../src", relativePath), "utf8");

const en = flattenCatalog(catalogs.en);
const zh = flattenCatalog(catalogs["zh-CN"]);

test("the main speed label stays ordinary and the tooltip states the estimate", () => {
  assert.equal(en["chat.usageThroughputLabel"], "Generation speed");
  assert.equal(zh["chat.usageThroughputLabel"], "生成速度");
  assert.doesNotMatch(en["chat.usageThroughputLabel"], /estimat/i);
  assert.doesNotMatch(zh["chat.usageThroughputLabel"], /估算/);

  assert.equal(
    en["chat.usageThroughputHelp"],
    "Client stream reception speed; token count is estimated.",
  );
  assert.equal(zh["chat.usageThroughputHelp"], "客户端接收流速度，token 数为估算值。");

  const inspector = source("components/ContextUsageInspector.tsx");
  assert.match(
    inspector,
    /<span title=\{t\("chat\.usageThroughputHelp"\)\}>\{t\("chat\.usageThroughputLabel"\)\}<\/span>/,
    "the speed-row label must carry the estimate explanation on hover",
  );
});

test("the child speed metric is labelled Speed and prints the exact tok/s unit", () => {
  assert.equal(en["chat.subagentThroughputLabel"], "Speed");
  assert.equal(zh["chat.subagentThroughputLabel"], "速度");
  assert.equal(en["chat.subagentThroughputValue"], "{{count}} tok/s");
  assert.equal(zh["chat.subagentThroughputValue"], "{{count}} tok/s");
  assert.doesNotMatch(en["chat.subagentThroughputLabel"], /estimat|tps/i);

  const tab = source("components/workpanel/SubagentTranscriptTab.tsx");
  assert.match(
    tab,
    /t\("chat\.subagentThroughputValue", \{\s*count: formatThroughputRate\(throughputRate, language\),/,
    "the child speed value must go through the localized tok/s unit",
  );
});
