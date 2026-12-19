/*
 * The reader-facing wording of the generation-speed figures.
 *
 * The main token panel keeps an ordinary label and explains the figure on
 * hover: the speed is the supplier-reported output token count over the full
 * model request time, including the wait for the first response and excluding
 * tool execution. The child header states the same figure as `Speed` with the
 * exact unit `tok/s` and no marker of its own.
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

test("the main speed label stays ordinary and the tooltip states the request figure", () => {
  assert.equal(en["chat.usageThroughputLabel"], "Generation speed");
  assert.equal(zh["chat.usageThroughputLabel"], "生成速度");
  assert.doesNotMatch(en["chat.usageThroughputLabel"], /estimat/i);
  assert.doesNotMatch(zh["chat.usageThroughputLabel"], /估算/);

  assert.equal(
    en["chat.usageThroughputHelp"],
    "Supplier-reported output tokens per full model request time, including the wait for the first response; excludes tool execution.",
  );
  assert.equal(
    zh["chat.usageThroughputHelp"],
    "模型供应商报告的输出 token 数除以完整请求耗时，包含首响应等待，不含工具执行时间。",
  );
  // The figure is reported, not estimated, and never described as a stream
  // reception speed.
  assert.doesNotMatch(en["chat.usageThroughputHelp"], /estimat|stream/i);
  assert.doesNotMatch(zh["chat.usageThroughputHelp"], /估算|接收流/);

  const inspector = source("components/ContextUsageInspector.tsx");
  assert.match(
    inspector,
    /<span title=\{t\("chat\.usageThroughputHelp"\)\}>\{t\("chat\.usageThroughputLabel"\)\}<\/span>/,
    "the speed-row label must carry the request explanation on hover",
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

test("the provider usage row states its whole-session scope in both locales", () => {
  assert.equal(en["chat.usageProviderUsageScope"], "Provider usage · this session");
  assert.equal(zh["chat.usageProviderUsageScope"], "模型用量 · 当前会话");
  const inspector = source("components/ContextUsageInspector.tsx");
  assert.match(
    inspector,
    /t\("chat\.usageProviderUsageScope"\)/,
    "the provider row must render its localized session scope",
  );
  assert.match(
    inspector,
    /usageSessionComplete/,
    "the provider row must know whether the session fold is complete",
  );
});

test("an incomplete provider fold is visibly partial in both locales", () => {
  assert.equal(en["chat.usageProviderUsagePartial"], "Provider usage · partial");
  assert.equal(zh["chat.usageProviderUsagePartial"], "模型用量 · 部分加载");
  const inspector = source("components/ContextUsageInspector.tsx");
  assert.match(
    inspector,
    /usageSessionComplete\s*\?\s*t\("chat\.usageProviderUsageScope"\)\s*:\s*t\("chat\.usageProviderUsagePartial"\)/,
    "the provider row label must switch to the localized partial scope while history loads",
  );
});
