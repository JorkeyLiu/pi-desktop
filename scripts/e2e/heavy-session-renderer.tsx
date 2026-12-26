/**
 * Heavy-session renderer consumer.
 *
 * Mounts the real ChatTranscript + SubagentDock against the real app store
 * (same surface as transcript-event-workload.tsx), then consumes synthetic
 * envelopes delivered by the Electron-main producer over an isolated IPC
 * bridge (window.heavyProducer, installed by the benchmark preload).
 *
 * Instrumentation is harness-side only, via public APIs:
 *   - handler entry/exit: wrapped around the production handleAgentEvent call
 *   - store commit: useAppStore.subscribe on messages identity
 *   - DOM-visible: rAF sampler checking each event's DOM predicate
 *     (row text contains expectText) over the recorder-model pending
 *     index (live records only; completed records leave once and are
 *     never re-scanned — see createPendingIndex). rAF is a
 *     DOM-visible/paint PROXY:
 *     it proves the row text reached the DOM by that frame, not that the
 *     frame was painted. The runner additionally capturePage-screenshots
 *     the final state. Never call this metric "paint".
 *   - frames / longtask / heap: rAF gaps, PerformanceObserver, memory API
 *   - finalize reduction: heavy-session-recorder-model.mjs attributes the
 *     in-memory records (direct/superseded/missing/not-eligible) and emits
 *     per-event rows + per-kind/category summaries + the legacy aggregate
 *
 * No per-event flushSync: events go through normal production scheduling
 * (message_update enters the store's frame batcher). Date.now is NOT
 * overridden — cross-process emitted->handler splits need the real wall
 * clock, corrected by the main-process calibration offset (sent back in
 * the finalize control message).
 *
 * Implementation is split across neighboring modules
 * (heavy-session-surface / -sampler / -visibility / -events / -checks /
 * -finalize / -records); this file keeps the entry point, mount,
 * bridge control handling, and wiring order. Behavior is unchanged.
 */
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { en } from "@pi-desktop/i18n";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { buildHeavyFixture, measureFixture } from "./heavy-session-fixture";
import { createPendingIndex } from "./heavy-session-recorder-model.mjs";
import { Surface, uiCommitHolder } from "./heavy-session-surface";
import { createFrameSampler } from "./heavy-session-sampler";
import { createIngestState, installEventIngestion } from "./heavy-session-events";
import { installVisibility } from "./heavy-session-visibility";
import { runFinalChecks } from "./heavy-session-checks";
import { finalize } from "./heavy-session-finalize";
import { frame, sleep, type Rec } from "./heavy-session-records";

async function main() {
  const bridge = globalThis.heavyProducer;
  if (!bridge) throw new Error("heavyProducer bridge missing (preload not installed)");
  // Wait for main to inject the resolved config.
  let config = globalThis.__HEAVY_CONFIG__;
  while (!config) {
    await sleep(10);
    config = globalThis.__HEAVY_CONFIG__;
  }
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });

  const originals = {
    getSession: api.getSession,
    listSessions: api.listSessions,
    pendingPlans: api.pendingPlans,
    listQueuedPrompts: api.listQueuedPrompts,
    composerCommands: api.composerCommands,
  };
  const errors: string[] = [];
  window.addEventListener("error", (event) => errors.push(String(event.error?.stack ?? event.message)));
  window.addEventListener("unhandledrejection", (event) => errors.push(String((event.reason as any)?.stack ?? event.reason)));

  const fixture = buildHeavyFixture(config);
  const fixtureStats = measureFixture(fixture, config);

  const initial = useAppStore.getState();
  const seedSettings: AppSettings = {
    theme: "system",
    defaultMode: "agent",
    enterToSend: true,
    onboardingDismissed: true,
    ...initial.settings,
    // Off so DOM-visible tracks store commits, not typewriter pacing
    // (same arm rationale as transcript-stream-pipeline). Recorded in JSON.
    smoothStreaming: false,
    thinkingDisplayMode: "detailed",
  };
  api.getSession = async () => ({ session: null });
  api.listSessions = async () => ({ sessions: [] });
  api.pendingPlans = async () => ({ plans: [], state: "inactive" });
  api.listQueuedPrompts = async () => ({ entries: [] });
  api.composerCommands = async () => ({ commands: [] });

  flushSync(() =>
    useAppStore.setState({
      providers: [],
      providerModels: {},
      sessions: [fixture.summary],
      activeSessionId: fixture.summary.id,
      messages: fixture.messages,
      page: "chat",
      runningSessions: { [fixture.summary.id]: true },
      isRunning: true,
      retainedTranscripts: {},
      sessionCompactions: {},
      sessionHistory: {},
      subagentHistory: fixture.subagentHistory,
      pendingPlans: {},
      pendingAsks: {},
      pendingPermissions: {},
      settings: seedSettings,
      notifications: [],
      workspace: undefined,
      selectingSessionId: undefined,
    } as any),
  );

  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const root = createRoot(host, { onUncaughtError: (error) => errors.push(String(error)) });
  flushSync(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <Surface />
      </I18nextProvider>,
    ),
  );
  await frame();
  await frame();
  await frame();
  const records = new Map<number, Rec>();
  const receivedSeqs: number[] = [];
  const ingest = createIngestState();

  // Live DOM-pending set owned by heavy-session-recorder-model.mjs
  // (createPendingIndex): a record enters once when its predicate is
  // registered and leaves once when stamped/deferred-out; the full
  // `records` map above remains the evidence store. Deferred/unknown
  // records stay pending by design — never dropped.
  const pendingIndex = createPendingIndex<Rec>();
  const sampler = createFrameSampler(host, pendingIndex);
  const { heartbeat } = installEventIngestion({
    bridge,
    pendingIndex,
    records,
    receivedSeqs,
    errors,
    ingest,
    fixtureSessionId: fixture.summary.id,
  });
  const { rotationEnabled, visibilityStats } = installVisibility({
    holder: uiCommitHolder,
    host,
    pendingIndex,
    config: config!,
    getTerminalRec: () => ingest.terminalRecRef,
  });

  const runFinalize = (expected: any) =>
    finalize(expected, {
      config: config!,
      host,
      pendingIndex,
      records,
      receivedSeqs,
      errors,
      ingest,
      heartbeat,
      rotationEnabled,
      visibilityStats,
      sampler,
      runChecks: (exp, domCatchUpMs, drainedAtWallMs) =>
        runFinalChecks(exp, {
          host,
          config: config!,
          records,
          receivedSeqs,
          errors,
          terminalHandled: ingest.terminalHandled,
          drainedAtWallMs,
          domCatchUpMs,
        }),
    });

  bridge.onControl((control: any) => {
    if (control.type === "calibration") {
      bridge!.ack({
        type: "calibration",
        pingId: control.pingId,
        mainWallMs: control.mainWallMs,
        rendererWallMs: Date.now(),
        rendererPerfMs: Math.round(performance.now() * 100) / 100,
      });
    } else if (control.type === "input-probe") {
      const el = host.querySelector<HTMLTextAreaElement>("[data-heavy-input-probe]");
      const startedWall = Date.now();
      const startedPerf = performance.now();
      if (el) {
        el.focus();
        el.value = `probe-${control.probeId}`;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const syncMs = performance.now() - startedPerf;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          bridge!.ack({
            type: "input-probe",
            probeId: control.probeId,
            startedWallMs: startedWall,
            syncDispatchMs: Math.round(syncMs * 100) / 100,
            toSecondRafMs: Math.round((performance.now() - startedPerf) * 10) / 10,
            wallMs: Date.now(),
          });
        });
      });
    } else if (control.type === "finalize") {
      runFinalize(control.expected).then(
        (result) => bridge!.ack({ type: "final", result }),
        (error) => bridge!.ack({ type: "final", result: { ok: false, failures: [`finalize threw: ${String((error as any)?.stack ?? error)}`] } }),
      );
    }
  });

  // Cached-history baseline (one read, before the producer starts): for
  // each of the first `cachedTabs` fixture scopes (the seeded cached
  // entries), record messages/context entry counts from the EXISTING
  // public store entries. Paired with renderer.targetCacheGrowth at
  // finalize. Scalars only; no new cache, loop, or timer. Applies to new
  // runs only — old runs report null here (NOT MEASURED).
  const cachedHistoryBaseline = (() => {
    const bucket: Record<string, any> = (useAppStore.getState() as any).subagentHistory?.[fixture.summary.id] ?? {};
    const perScope: Record<string, { messages: number | null; context: number | null }> = {};
    for (const chain of fixture.chains.slice(0, config!.cachedTabs)) {
      const entry = bucket[chain.root] ?? null;
      perScope[chain.root] = {
        messages: entry && Array.isArray(entry.messages) ? entry.messages.length : null,
        context: entry && Array.isArray(entry.context) ? entry.context.length : null,
      };
    }
    const counts = Object.values(perScope);
    return {
      perScope,
      maxMessages: counts.reduce((m, s) => (s.messages !== null && (m === null || s.messages > m) ? s.messages : m), null as number | null),
      maxContext: counts.reduce((m, s) => (s.context !== null && (m === null || s.context > m) ? s.context : m), null as number | null),
      note: "initial entry counts read once at ready (before producer start); paired with renderer.targetCacheGrowth final counts. Old runs: NOT MEASURED (null).",
    };
  })();

  bridge.ack({
    type: "ready",
    sessionId: fixture.summary.id,
    tailId: fixture.tailId,
    fixtureStats,
    chains: fixture.chains,
    mountedRowsAtReady: host.querySelectorAll(".message-row").length,
    cachedHistoryBaseline,
    environment: {
      userAgent: navigator.userAgent,
      hardwareConcurrency: navigator.hardwareConcurrency,
      devicePixelRatio: window.devicePixelRatio,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    },
    perfOriginWallMs: Date.now() - performance.now(),
  });
}

main().catch((error) => {
  // Surface as a final ack so main can report a structured failure.
  try {
    globalThis.heavyProducer?.ack({
      type: "final",
      result: { ok: false, failures: [`renderer bootstrap threw: ${String((error as any)?.stack ?? error)}`] },
    });
  } catch {
    console.error("heavy-session bootstrap failed", error);
  }
});
