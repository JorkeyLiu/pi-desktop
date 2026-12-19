#!/usr/bin/env node
// P4 baseline: the real provider stream pipeline, measured at its existing
// boundaries — no production instrumentation, no real provider, nothing
// beyond 127.0.0.1. One loopback SSE fixture (see
// `scripts/e2e/taskflow-harness.mjs`, opt-in `queueStream`) feeds synthetic
// chunks on two deterministic schedules through the built Desktop's actual
// sidecar, main process, preload IPC, and renderer. Test-side recorders
// installed via CDP evaluate observe two renderer boundaries that production
// code already crosses:
//
//   1. IPC receipt: a preload `piDesktop.on(agentMessage)` listener records
//      every envelope for this session as it arrives in the renderer, with
//      the envelope's own `ts`, the renderer wall clock, and a monotonic
//      `performance.now()` stamp.
//   2. Visible commit: a `requestAnimationFrame` sampler records the first
//      frame at which each chunk's unique token appears in the transcript
//      DOM — the paint boundary the renderer's frame batcher publishes to.
//
// What `envelope.ts` is (verified in source, not assumed): there is no
// `envelope.ts` module; `AgentEventEnvelope.ts` is stamped with `Date.now()`
// at emit time in the *originating* process — in the agent sidecar by
// `NativePiSession.emit` (`packages/agent-runtime/src/native-pi-session.ts`)
// for streamed assistant events, in Electron main for user-message admission
// events (`apps/desktop/electron/main/ipc/agent-ipc.ts`). Main forwards the
// sidecar envelope unchanged to the renderer
// (`apps/desktop/electron/main/runtime/sidecar.ts`, `native.agent.event` and
// `agent.event` paths). So `ts` is an origin-process wall-clock at emit, NOT
// a provider-chunk time and NOT a renderer receipt time. All processes here
// are on one host, so wall-clock subtraction across them is meaningful to
// within same-host clock discipline, but it is not a monotonic guarantee:
// this runner reports the split and flags negative/unmappable points as
// unknown instead of inventing a value. The receipt→visible split uses one
// renderer clock (`performance.now()`) throughout and is not cross-process.
//
// Assertions are exactness only: final response text, ordered lifecycle
// (message_start → message_update* → message_end → terminal), and token
// visibility order. Latencies are reported as distributions, never asserted.
//
// Smooth-streaming A/B (attribution, not a new metric): the bubble releases
// text through `useSmoothText` at a ~60 chars/s base rate (adaptive only
// above a ~30-char backlog), so the receipt→DOM-visible split in the
// default arm is dominated by intended typewriter pacing — e.g. a 5-char
// chunk needs ~83ms to fully appear — not by queue/store latency. Setting
// `PI_E2E_SMOOTH_STREAMING=off` persists `smoothStreaming: false` to host
// storage BEFORE launch and verifies it by readback after boot: a runtime
// settings write does not reach the already-loaded renderer store (its only
// settings-changed subscription applies theme patches), so seeded storage
// is the authority for this arm. The configured value, the OS reduced-motion
// match, and the resulting effective-enabled flag are recorded in the
// RESULT. In the off arm the full-marker DOM sample time is the
// store-commit→DOM boundary only — it is still not a paint time. Production
// defaults are never changed: the write lands in this run's isolated data dir.
//
// Keyboard latency: the existing probe for input responsiveness lives in the
// isolated fixture `scripts/e2e-renderer-responsiveness.mjs` (native input
// events against a synthetic renderer). Reproducing it inside this hidden,
// unfocused real-app window would mean duplicating that probe, so this run
// records `keyboardP95Ms: null` with the reason and reports rAF frame-gap
// distribution during streaming as the adjacent renderer-scheduling signal.
//
// Launch: `node scripts/e2e-transcript-stream-pipeline.mjs` from the repo
// root. Requires the same runnable tree as the taskflow runners (Desktop JS
// build, Electron binary, Rust host). `PI_TASKFLOW_KEEP=1` keeps the temp
// tree. Prints one `RESULT {...}` JSON line carrying provenance and the
// per-schedule measurements.
import assert from "node:assert/strict";

import { repositoryRoot } from "./e2e/boot.mjs";
import { Host } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requireRunnableTree,
  row,
  seedSession,
  startModelFixture,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-transcript-stream-pipeline-baseline";
const root = repositoryRoot();
const keep = process.env.PI_TASKFLOW_KEEP === "1";
const paths = createTaskflowWorkspace("pi-stream-pipeline", keep);
const runResult = { scenario: SCENARIO, schedules: {} };

/** Deterministic schedule: unique tokens, spaced or bursty write cadence. */
function makeSchedule(name, tokenPrefix, count, delayFor) {
  const pieces = [];
  for (let i = 0; i < count; i += 1) {
    const token = `${tokenPrefix}${String(i).padStart(2, "0")}`;
    pieces.push({ token, text: `${token} `, delayMs: delayFor(i) });
  }
  return {
    name,
    pieces,
    expected: pieces.map((piece) => piece.text).join(""),
    tokens: pieces.map((piece) => piece.token),
    cumulativeLengths: pieces.reduce((acc, piece, i) => {
      acc.push((acc[i - 1] ?? 0) + piece.text.length);
      return acc;
    }, []),
  };
}

const SCHEDULES = [
  makeSchedule("spaced-50ms", "SP", 12, (i) => (i === 0 ? 0 : 50)),
  // Bursts of 10 back-to-back writes, 80ms pause between bursts.
  makeSchedule("bursty-10-per-80ms", "BU", 30, (i) => (i === 0 || i % 10 === 0 ? 80 : 0)),
];

function stats(values) {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return { count: 0 };
  const at = (p) => clean[Math.min(clean.length - 1, Math.ceil(clean.length * p) - 1)];
  return {
    count: clean.length,
    min: round(clean[0]),
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(clean.at(-1)),
    mean: round(clean.reduce((sum, value) => sum + value, 0) / clean.length),
  };
}

function round(value) {
  return Math.round(value * 10) / 10;
}

function gaps(times) {
  return times.slice(1).map((time, i) => time - times[i]);
}

/**
 * Map each scheduled chunk to its pipeline points. A chunk↔envelope match is
 * only claimed when a content-bearing receipt's reconstructed cumulative
 * text length (message_start content + appended `deltaText` frames) lands
 * exactly on the chunk's cumulative length (unambiguous); anything else
 * stays unknown. Receipt→visible uses renderer `performance.now()` on both ends.
 */
function mapChunks(schedule, writes, receipts, visible) {
  // Content-bearing assistant receipts: the first chunk(s) can ride
  // message_start, the rest message_update; rapid bursts may coalesce into
  // fewer receipts that each carry several chunks at once.
  const updates = receipts.filter(
    (entry) =>
      entry.role === "assistant" &&
      (entry.type === "message_start" || entry.type === "message_update") &&
      entry.cumulativeLength !== null &&
      entry.cumulativeLength !== undefined,
  );
  return schedule.pieces.map((piece, index) => {
    const write = writes.filter((entry) => entry.kind === "chunk")[index] ?? null;
    const target = schedule.cumulativeLengths[index];
    const exact = updates.find((entry) => entry.cumulativeLength === target) ?? null;
    const receipt = exact ?? updates.find((entry) => entry.cumulativeLength >= target) ?? null;
    const visibleAt = visible[piece.token] ?? null;
    return {
      index,
      token: piece.token,
      scheduledDelayMs: piece.delayMs,
      write: write ? { seq: write.seq, atEpochMs: write.at, bytes: write.bytes } : null,
      envelopeTs: exact ? exact.envelopeTs : null,
      exactLengthMatch: Boolean(exact),
      mappingBasis: exact ? "exact-cumulative-length" : receipt ? "first-receipt-reaching-cumulative-length (coalesced; per-chunk envelope split unknown)" : null,
      receipt: receipt
        ? { atEpochMs: receipt.receivedAtEpochMs, atPerfMs: receipt.receivedAtPerfMs, envelopeTs: receipt.envelopeTs }
        : null,
      visibleAtPerfMs: visibleAt,
      providerWriteToEnvelopeTsMs:
        write && exact ? exact.envelopeTs - write.at : null,
      envelopeTsToReceiptMs:
        exact ? receipt.receivedAtEpochMs - exact.envelopeTs : null,
      receiptToVisibleMs:
        receipt && visibleAt !== null ? round(visibleAt - receipt.receivedAtPerfMs) : null,
    };
  });
}

let tree = null;
let fixture = null;
let driver = null;

async function main() {
  tree = requireRunnableTree();
  fixture = await startModelFixture({ answer: "unused default" });
  const { sessionId } = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Stream pipeline baseline fixture",
    rows: [row("pipe-user-seed", "user", "Seed turn for the stream pipeline baseline.")],
  });
  runResult.seeded = { sessionId };

  // Smooth-streaming arm (see header): opt-in via PI_E2E_SMOOTH_STREAMING=off.
  // The off value is persisted to host storage BEFORE the app launches, via
  // the same Host boundary seedSession uses, because the renderer store loads
  // settings once at boot and a runtime settings write only ever patches its
  // theme (useAppShellRuntime). The default arm writes nothing.
  const smoothArm = process.env.PI_E2E_SMOOTH_STREAMING === "off" ? "off" : "default";
  if (smoothArm === "off") {
    const host = new Host(tree.hostBinary, paths.dataDir, { quiet: true });
    await host.start();
    try {
      await host.call("settings.set", { smoothStreaming: false });
    } finally {
      await host.stop();
    }
  }

  driver = await createDesktopDriver({ tree, paths });
  await driver.launch();
  try {
    await driver.selectSession(sessionId);
    await waitFor(
      () =>
        driver.evaluate(
          `Boolean(document.querySelector('[data-sidebar-session-row="${sessionId}"]') || document.querySelector('[data-scroll-owner="transcript"]'))`,
        ),
      60_000,
      "session selected in the renderer",
    );

    // Read back the configured arm through the real settings IPC after boot,
    // so the recorded value is verified, not assumed.
    const configuredSettings = await driver.invoke("window.piDesktop.channels.invoke.settingsGet");
    const reducedMotion = await driver.evaluate(
      `window.matchMedia("(prefers-reduced-motion: reduce)").matches === true`,
    );
    const configuredSmoothStreaming = configuredSettings?.smoothStreaming ?? null;
    runResult.smoothStreamingArm = {
      env: process.env.PI_E2E_SMOOTH_STREAMING ?? null,
      arm: smoothArm,
      configuredSmoothStreaming,
      reducedMotion,
      effectiveSmoothingEnabled: configuredSmoothStreaming !== false && !reducedMotion,
      note: "Default arm: useSmoothText releases at ~60 chars/s base (adaptive above ~30-char backlog), so receipt-to-DOM-visible is dominated by intended pacing (5 chars ≈ 83ms). Off arm: full-marker DOM sample time is the store-commit-to-DOM boundary only, still not a paint time.",
    };
    if (smoothArm === "off") {
      assert.equal(configuredSmoothStreaming, false, "smoothStreaming=false seeded in host storage before launch and read back after boot");
    }

    for (const schedule of SCHEDULES) {
      await runSchedule(schedule, sessionId);
    }
    assert.deepEqual(driver.exceptions, [], "the renderer raised no exception during the run");
    assert.deepEqual(fixture.failures, [], "the model fixture saw no request it could not answer");
  } finally {
    await driver.stop();
  }
}

async function runSchedule(schedule, sessionId) {
  const writesBefore = fixture.writes.length;
  const requestsBefore = fixture.requests.length;

  // Install both recorders before the prompt so receipt and the first frame
  // are observed from the first chunk. Recorder 1 sees every envelope at the
  // preload boundary; recorder 2 samples the transcript DOM per rAF.
  await driver.evaluate(`(() => {
    window.__PIPE_RECEIPTS__ = [];
    window.__PIPE_UNSUB__?.();
    window.__PIPE_UNSUB__ = window.piDesktop.on(
      window.piDesktop.channels.event.agentMessage,
      (envelope) => {
        if (!envelope || envelope.sessionId !== ${JSON.stringify(sessionId)}) return;
        const event = envelope.event || {};
        const message = event.message || {};
        const rawContent = message.content;
        let textContent = null;
        if (typeof rawContent === "string") textContent = rawContent;
        else if (Array.isArray(rawContent)) {
          textContent = rawContent.map((block) => (typeof block === "string" ? block : block?.text || "")).join("");
        } else if (rawContent && typeof rawContent === "object" && typeof rawContent.text === "string") {
          textContent = rawContent.text;
        }
        window.__PIPE_RECEIPTS__.push({
          receivedAtEpochMs: Date.now(),
          receivedAtPerfMs: performance.now(),
          envelopeTs: envelope.ts ?? null,
          announceOrder: envelope.announceOrder ?? null,
          type: event.type,
          role: message.role || null,
          messageId: message.id || null,
          contentLength: textContent === null ? null : textContent.length,
          content: textContent,
          // Append-only stream frames omit growing content from message;
          // the text rides in deltaText (shared AgentEvent contract).
          deltaText: typeof event.deltaText === "string" ? event.deltaText : null,
          stream: event.stream || null,
        });
      },
    );
    window.__PIPE_VISIBLE__ = {};
    window.__PIPE_FRAMES__ = [];
    window.__PIPE_DONE__ = false;
    const tokens = ${JSON.stringify(schedule.tokens)};
    const scan = () => {
      window.__PIPE_FRAMES__.push(performance.now());
      const text = document.querySelector('[data-scroll-owner="transcript"]')?.textContent || "";
      for (const token of tokens) {
        if (window.__PIPE_VISIBLE__[token] === undefined && text.includes(token)) {
          window.__PIPE_VISIBLE__[token] = performance.now();
        }
      }
      if (!window.__PIPE_DONE__) requestAnimationFrame(scan);
    };
    requestAnimationFrame(scan);
    return true;
  })()`);

  fixture.queueStream(schedule.pieces);
  await driver.sendPrompt(`Stream the ${schedule.name} fixture please.`);
  await driver.waitForIdle(sessionId, `${schedule.name}: turn idle`);

  // Let the sampler observe the terminal paint and a settling frame, then stop it.
  await waitFor(
    async () => {
      const visible = await driver.evaluate(`window.__PIPE_VISIBLE__ || {}`);
      return schedule.tokens.every((token) => visible[token] !== undefined);
    },
    30_000,
    `${schedule.name}: every token visible in the transcript DOM`,
  );
  await driver.evaluate(`(() => { window.__PIPE_DONE__ = true; return true; })()`);

  const receipts = await driver.evaluate(`window.__PIPE_RECEIPTS__ || []`);
  // Reconstruct the live row's cumulative text length per receipt: start
  // carries initial content, delta frames append `deltaText`, end carries
  // the full content. This is the length a chunk's cumulative target maps to.
  let cumulative = null;
  for (const entry of receipts) {
    if (entry.role !== "assistant") continue;
    if (entry.type === "message_start") cumulative = entry.contentLength;
    else if (entry.type === "message_update") {
      if (entry.deltaText !== null) cumulative = (cumulative ?? 0) + entry.deltaText.length;
      else if (entry.contentLength !== null) cumulative = entry.contentLength;
    } else if (entry.type === "message_end") cumulative = entry.contentLength;
    entry.cumulativeLength = cumulative;
  }
  const visible = await driver.evaluate(`window.__PIPE_VISIBLE__ || {}`);
  const frames = await driver.evaluate(`window.__PIPE_FRAMES__ || []`);
  await driver.evaluate(`window.__PIPE_UNSUB__?.()`);

  const writes = fixture.writes.slice(writesBefore);
  assert.equal(fixture.requests.length, requestsBefore + 1, `${schedule.name}: exactly one model request`);
  assert.equal(
    writes.filter((entry) => entry.kind === "chunk").length,
    schedule.pieces.length,
    `${schedule.name}: fixture wrote one SSE chunk per scheduled piece`,
  );

  // ---- exactness: final response, ordered lifecycle ----
  const detail = await driver.sessionDetail(sessionId);
  const assistantRows = (detail.messages ?? []).filter((message) => message.role === "assistant");
  const finalAssistant = assistantRows.at(-1);
  assert.ok(finalAssistant, `${schedule.name}: a persisted assistant row exists`);
  assert.equal(finalAssistant.content, schedule.expected, `${schedule.name}: final persisted response is exact`);

  const lifecycle = receipts.filter((entry) => entry.role === "assistant" || entry.type.startsWith("turn_") || entry.type.startsWith("agent_"));
  const types = lifecycle.map((entry) => entry.type);
  const firstUpdate = types.indexOf("message_update");
  const messageEnd = types.indexOf("message_end");
  const assistantStart = lifecycle.findIndex((entry) => entry.role === "assistant" && entry.type === "message_start");
  assert.ok(assistantStart >= 0, `${schedule.name}: assistant lifecycle includes message_start`);
  assert.ok(firstUpdate > assistantStart, `${schedule.name}: message_update events follow message_start`);
  assert.ok(messageEnd > firstUpdate, `${schedule.name}: message_end follows the updates`);
  const terminal = types.findIndex((type, i) => i > messageEnd && (type === "turn_end" || type === "agent_end"));
  assert.ok(terminal > messageEnd, `${schedule.name}: a terminal turn/agent barrier follows message_end`);
  const endReceipt = lifecycle[messageEnd];
  assert.equal(endReceipt.content, schedule.expected, `${schedule.name}: message_end carries the exact final content`);
  const updateLengths = lifecycle.filter((entry) => entry.type === "message_update").map((entry) => entry.cumulativeLength);
  assert.ok(
    updateLengths.every((length, i) => length !== null && (i === 0 || length >= updateLengths[i - 1])),
    `${schedule.name}: message_update cumulative text lengths are non-decreasing`,
  );
  const visibleOrder = schedule.tokens.map((token) => visible[token]);
  assert.ok(
    visibleOrder.every((time, i) => i === 0 || time >= visibleOrder[i - 1]),
    `${schedule.name}: tokens become visible in schedule order`,
  );

  // ---- measurement report (distributions only, no latency assertions) ----
  const chunkMap = mapChunks(schedule, writes, receipts, visible);
  const chunkWrites = writes.filter((entry) => entry.kind === "chunk");
  const countsByType = {};
  for (const entry of receipts) countsByType[entry.type] = (countsByType[entry.type] ?? 0) + 1;

  runResult.schedules[schedule.name] = {
    prompt: `Stream the ${schedule.name} fixture please.`,
    expectedFinalText: schedule.expected,
    fixture: {
      requestIndex: requestsBefore,
      chunkWrites: chunkWrites.length,
      totalBytesWritten: writes.reduce((sum, entry) => sum + entry.bytes, 0),
      chunkBytes: chunkWrites.map((entry) => entry.bytes),
      writeGapMs: stats(gaps(chunkWrites.map((entry) => entry.at))),
      scheduledDelaysMs: schedule.pieces.map((piece) => piece.delayMs),
    },
    ipcReceipts: {
      totalForSessionDuringTurn: receipts.length,
      countsByType,
      assistantUpdateCount: updateLengths.length,
      contentBearing: receipts
        .filter((entry) => entry.role === "assistant" && entry.cumulativeLength !== null && entry.cumulativeLength !== undefined)
        .map((entry) => ({
          type: entry.type,
          contentLength: entry.contentLength,
          deltaTextLength: entry.deltaText === null ? null : entry.deltaText.length,
          cumulativeLength: entry.cumulativeLength,
          envelopeTs: entry.envelopeTs,
          receivedAtEpochMs: entry.receivedAtEpochMs,
          receivedAtPerfMs: round(entry.receivedAtPerfMs),
        })),
    },
    chunks: chunkMap,
    splitsMs: {
      providerWriteToEnvelopeTs: stats(chunkMap.map((chunk) => chunk.providerWriteToEnvelopeTsMs)),
      envelopeTsToRendererReceipt: stats(chunkMap.map((chunk) => chunk.envelopeTsToReceiptMs)),
      rendererReceiptToVisibleCommit: stats(chunkMap.map((chunk) => chunk.receiptToVisibleMs)),
      note: "providerWriteToEnvelopeTs is same-host wall clock across processes (fixture node -> sidecar emit stamp) and includes SSE parse; envelopeTsToReceipt is sidecar emit -> renderer preload receipt (main forwarding + IPC). Only exact cumulative-length matches contribute; others are null/unknown. receiptToVisible is single-renderer performance.now().",
    },
    rendererFrames: {
      count: frames.length,
      gapMs: stats(gaps(frames)),
    },
    keyboardP95Ms: null,
    keyboardP95Note:
      "Not recorded: the input-responsiveness probe is the isolated fixture in scripts/e2e-renderer-responsiveness.mjs (native input events, synthetic renderer); duplicating it in this hidden unfocused window is out of scope for this baseline. rAF frame gaps above are the adjacent scheduling signal.",
    envelopeTsNote:
      "AgentEventEnvelope.ts is Date.now() at emit in the originating process (sidecar for streamed events, main for user admission), forwarded unchanged through main. It is not a provider or receipt timestamp.",
  };
}

main()
  .then(() => {
    console.log(
      `RESULT ${JSON.stringify({
        ...captureProvenance({ scenario: SCENARIO, root, tree: tree ?? requireRunnableTree(), paths }),
        status: "PASS",
        evidence: runResult,
      })}`,
    );
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 8).join(" | ") : String(error);
    console.error(
      `RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, schedules: runResult.schedules })}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await driver?.stop();
    } catch {
      // A failed teardown must not mask the run result.
    }
    try {
      await fixture?.close();
    } catch {
      // Same: the RESULT line is authoritative.
    }
    removeTaskflowWorkspace(paths);
  });
