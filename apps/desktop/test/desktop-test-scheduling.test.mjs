import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");
const desktopPackage = JSON.parse(read("../package.json"));
const wrapperSource = read("../../../scripts/run-desktop-tests.mjs");
const performanceSource = read("./chat-links-performance.test.mjs");
const performanceWorkerSource = read("./chat-links-performance-worker.mjs");

test("the desktop test script is the sequential wrapper", () => {
  assert.equal(desktopPackage.scripts.test, "node ../../scripts/run-desktop-tests.mjs");
});

test("the parallel suite is one extglob excluding only the scanner performance test", () => {
  assert.match(wrapperSource, /SUITE_GLOB = "test\/!\(chat-links-performance\)\.test\.mjs"/);
  assert.match(wrapperSource, /globSync\(SUITE_GLOB/);
  assert.match(wrapperSource, /n !== PERFORMANCE_TEST/);
});

test("targeted files run once, flags are hoisted, and the perf test never co-runs", () => {
  assert.match(wrapperSource, /if \(files\.length > 0\)/);
  assert.match(wrapperSource, /runOwner\(\[\.\.\.ownerFlags, "--test", \.\.\.nodeFlags, \.\.\.files\]\)/);
  assert.match(wrapperSource, /OWNER_VALUE_FLAGS/);
  assert.match(wrapperSource, /NODE_VALUE_FLAGS/);
  assert.doesNotMatch(wrapperSource, /retry/i);
});

test("normal mode runs both steps through the owner and neither masks the other", () => {
  assert.match(wrapperSource, /run-node-tests\.mjs/);
  assert.match(wrapperSource, /if \(exitCode === 0\) exitCode = performanceCode;/);
});

test("the performance test keeps its original measurement and thresholds", () => {
  assert.match(performanceSource, /30_000.*p95Ms <= 10/);
  assert.match(performanceSource, /100_000.*p95Ms <= 25/);
  assert.match(performanceWorkerSource, /length: 20/);
  assert.match(performanceWorkerSource, /p95Ms: durations\[18\]/);
});
