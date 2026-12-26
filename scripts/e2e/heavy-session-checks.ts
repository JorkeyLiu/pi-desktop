/**
 * Heavy-session final-state checks: tail/segment/snapshot/child/last-task
 * verification against public store state, rotation ledger, target-pool
 * cache-growth evidence, observed-Turns tally, and the aggregate failure
 * list. Extracted verbatim from `heavy-session-renderer.tsx`'s finalize;
 * every check, message string, and failure order is unchanged. Pure with
 * respect to its injected inputs (host/config/records/expected ledger).
 */
import { fnv1a, type Rec } from "./heavy-session-records";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

export type FinalChecksDeps = {
  host: HTMLElement;
  config: { tailId: string; sessionId: string };
  records: Map<number, Rec>;
  receivedSeqs: number[];
  errors: string[];
  terminalHandled: boolean;
  drainedAtWallMs: number | null;
  domCatchUpMs: number | null;
};

export function runFinalChecks(expected: any, deps: FinalChecksDeps) {
  const { host, config, records, receivedSeqs, errors, terminalHandled, drainedAtWallMs, domCatchUpMs } = deps;

    // Final-state checks (correctness, separate from performance stats).
    const failures: string[] = [];
    const state = useAppStore.getState();
    const tailRow = (state.messages as any[]).find((m) => m.id === config.tailId);
    const tailContent: string = typeof tailRow?.content === "string" ? tailRow.content : "";
    const tailHash = fnv1a(tailContent);
    // Global tail hash/length describe the fixture tail row. In rotation
    // mode that row is segment 1 only, while producer tailHash/tailLength
    // accumulate ALL segments — the gate there is the per-segment ledger
    // below (which includes segment 1). Default mode keeps the legacy gate.
    if (!expected.rotation?.enabled) {
      if (tailHash !== expected.tailHash) failures.push(`tail hash mismatch: store ${tailHash} != producer ${expected.tailHash}`);
      if (tailContent.length !== expected.tailLength) failures.push(`tail length mismatch: store ${tailContent.length} != producer ${expected.tailLength}`);
    }

    // Every main-message segment (rotation mode: fixture tail + generated
    // segments; default mode: exactly the tail, duplicating the global
    // checks above as a per-segment record) verified against store state:
    // full content hash + length, completion status, usage and store
    // order. Segments complete in generation order; store array order
    // must match (historical rows may precede them, Task/child rows may
    // interleave — only relative segment order is asserted).
    const mainMessageChecks: Array<{
      id: string; turnId: string; generation: number; ok: boolean; problems: string[];
      storeHash: number | null; storeLength: number | null; storeStatus: string | null; storeIndex: number | null;
    }> = [];
    {
      let previousIndex = -1;
      for (const seg of expected.mainMessages ?? []) {
        const problems: string[] = [];
        const index = (state.messages as any[]).findIndex((m) => m.id === seg.id);
        const row = index >= 0 ? (state.messages as any[])[index] : null;
        const content: string = typeof row?.content === "string" ? row.content : "";
        const storeHash = row ? fnv1a(content) : null;
        if (!row) problems.push("segment row missing in store");
        if (row && storeHash !== seg.hash) problems.push(`content hash mismatch: store ${storeHash} != producer ${seg.hash}`);
        if (row && content.length !== seg.bytes) problems.push(`content length mismatch: store ${content.length} != producer ${seg.bytes}`);
        if (row && seg.completed && row.status !== "complete") problems.push(`status mismatch: store=${String(row.status)} != complete`);
        if (row && seg.usage) {
          const usage = row.usage ?? null;
          if (
            !usage ||
            usage.inputTokens !== seg.usage.inputTokens ||
            usage.outputTokens !== seg.usage.outputTokens ||
            usage.totalTokens !== seg.usage.totalTokens
          ) {
            problems.push(`usage mismatch: store=${JSON.stringify(usage)} != producer=${JSON.stringify(seg.usage)}`);
          }
        }
        if (index >= 0 && index <= previousIndex) problems.push(`store order violation: index ${index} <= previous segment index ${previousIndex}`);
        if (index >= 0) previousIndex = index;
        const ok = problems.length === 0;
        mainMessageChecks.push({
          id: seg.id, turnId: seg.turnId, generation: seg.generation, ok, problems,
          storeHash, storeLength: row ? content.length : null, storeStatus: row?.status ?? null, storeIndex: index >= 0 ? index : null,
        });
        if (!ok) failures.push(`main-message generation=${seg.generation} id=${seg.id}: ${problems.join("; ")}`);
      }
    }
    const rotationLedger: any = expected.rotation ?? { enabled: false };
    if (rotationLedger.enabled) {
      // Rotation completeness: every boundary the producer completed must
      // be a verified complete segment, and the ledger generation must
      // equal the number of segments actually checked.
      const completedCount = (expected.mainMessages ?? []).filter((seg: any) => seg.completed).length;
      if (completedCount !== rotationLedger.boundaries) {
        failures.push(`rotation boundary count mismatch: completed segments=${completedCount} != ledger boundaries=${rotationLedger.boundaries}`);
      }
      if ((expected.mainMessages ?? []).length !== rotationLedger.generation) {
        failures.push(`rotation generation mismatch: segments=${(expected.mainMessages ?? []).length} != ledger generation=${rotationLedger.generation}`);
      }
      const tailSeg = (expected.mainMessages ?? [])[(expected.mainMessages ?? []).length - 1];
      if (!tailSeg?.completed) failures.push("rotation final segment not completed at drain (beginFinish boundary lost)");
    }

    let missingSeqs: number[] = [];
    {
      const seen = new Set(receivedSeqs);
      for (let seq = 1; seq <= expected.events; seq += 1) if (!seen.has(seq)) missingSeqs.push(seq);
      if (missingSeqs.length > 30) missingSeqs = missingSeqs.slice(0, 30);
    }

    // Every snapshot actually generated this run (historical AND hs-task
    // calls created by this run), final value per call, verified against
    // public store state toolResult.details {turns, toolCalls}. The producer
    // intent values come from the recorded wire generation, not from
    // re-running store logic.
    const snapshotChecks: Record<
      string,
      { expectedTurns: number; storeTurns: number | null; expectedToolCalls: number | null; storeToolCalls: number | null; ok: boolean }
    > = {};
    for (const [callId, snap] of Object.entries(expected.snapshots ?? {}) as Array<
      [string, { turns: number; toolCalls?: number | null }]
    >) {
      const row = (state.messages as any[]).find((m) => m.id === callId);
      const details = row?.toolResult?.details ?? null;
      const storeTurns = details?.turns ?? null;
      const storeToolCalls = details?.toolCalls ?? null;
      const expectedToolCalls = snap.toolCalls ?? null;
      const ok = storeTurns === snap.turns && (expectedToolCalls === null || storeToolCalls === expectedToolCalls);
      snapshotChecks[callId] = {
        expectedTurns: snap.turns,
        storeTurns,
        expectedToolCalls,
        storeToolCalls,
        ok,
      };
      if (!ok) {
        failures.push(
          `snapshot mismatch for ${callId}: store turns=${storeTurns} toolCalls=${storeToolCalls} != producer turns=${snap.turns} toolCalls=${expectedToolCalls}`,
        );
      }
    }

    // Every child-end actually generated this run, verified against public
    // store state: row exists by childId, content equals recorded wire
    // content, usage equals recorded wire usage, parentToolCallId and status.
    const childChecks: Array<{ seq: number; childId: string; ok: boolean; problems: string[] }> = [];
    for (const child of expected.childEnds ?? []) {
      const problems: string[] = [];
      const row = (state.messages as any[]).find((m) => m.id === child.childId);
      if (!row) {
        problems.push("child-end row missing in store");
      } else {
        if (row.content !== child.content) {
          problems.push(
            `content mismatch: store length=${typeof row.content === "string" ? row.content.length : typeof row.content} != producer length=${child.content.length}`,
          );
        }
        const usage = row.usage ?? null;
        if (
          !usage ||
          usage.inputTokens !== child.usage.inputTokens ||
          usage.outputTokens !== child.usage.outputTokens ||
          usage.totalTokens !== child.usage.totalTokens
        ) {
          problems.push(
            `usage mismatch: store=${JSON.stringify(usage)} != producer=${JSON.stringify(child.usage)}`,
          );
        }
        if (row.parentToolCallId !== child.parentCallId) {
          problems.push(`parent mismatch: store=${String(row.parentToolCallId)} != producer=${child.parentCallId}`);
        }
        if (row.status !== "complete") problems.push(`status mismatch: store=${String(row.status)} != complete`);
      }
      const ok = problems.length === 0;
      childChecks.push({ seq: child.seq, childId: child.childId, ok, problems });
      if (!ok) failures.push(`child-end seq=${child.seq} id=${child.childId}: ${problems.join("; ")}`);
    }

    const lastTaskChecks: any = null;
    let lastTaskDom: any = null;
    if (expected.lastTask) {
      const rowEl = host.querySelector(`[data-message-id="${expected.lastTask.callId}"]`);
      const rect = rowEl?.getBoundingClientRect();
      // Chain-level display contract (producer reference model): the card's
      // title is the chain's earliest description (fixture chainTitle), and
      // Turns shows the chain sum (chainTurns at finalize). The segment's own
      // description may also be rendered on the card body, so either
      // fixture-known string satisfies visibility — the check itself (mounted
      // + a known title/description visible) is retained, not weakened.
      const rowText = rowEl?.textContent ?? "";
      const displayTurns = expected.lastTask.chainTurns ?? expected.lastTask.turns;
      lastTaskDom = {
        callId: expected.lastTask.callId,
        mounted: Boolean(rowEl),
        descriptionVisible: Boolean(
          rowText.includes(expected.lastTask.description) ||
            (expected.lastTask.chainTitle ? rowText.includes(expected.lastTask.chainTitle) : false),
        ),
        turnsDomVisible:
          displayTurns === null || displayTurns === undefined
            ? null
            : rowText.includes(`Turns ${new Intl.NumberFormat("en-US").format(displayTurns)}`),
        rect: rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null,
        inViewport: rect ? rect.bottom > 0 && rect.top < window.innerHeight && rect.height > 0 : false,
      };
      if (!lastTaskDom.mounted || !lastTaskDom.descriptionVisible) {
        failures.push(`last task card not visibly mounted with its description: ${JSON.stringify(lastTaskDom)}`);
      }
    }
    void lastTaskChecks;

    // Final DOM presence derives from the last segment in the ledger
    // (default mode: the fixture tail — identical legacy fields).
    const finalSegment = Array.isArray(expected.mainMessages) && expected.mainMessages.length > 0
      ? expected.mainMessages[expected.mainMessages.length - 1]
      : null;
    const finalRowId: string = finalSegment?.id ?? config.tailId;
    const finalToken: string | null = finalSegment ? (finalSegment.lastToken ?? null) : (expected.lastDeltaToken ?? null);
    const tailEl = host.querySelector(`[data-message-id="${finalRowId}"]`);
    const tailRect = tailEl?.getBoundingClientRect();
    const tailDomText = tailEl?.textContent ?? "";
    const tailDom = {
      mounted: Boolean(tailEl),
      lastTokenVisible: finalToken ? tailDomText.includes(finalToken) : null,
      domTextLength: tailDomText.length,
      domTextTail: tailDomText.slice(-80),
      domTextHead: tailDomText.slice(0, 80),
      domCatchUpWaitMs: domCatchUpMs,
      rect: tailRect ? { top: tailRect.top, bottom: tailRect.bottom, height: tailRect.height } : null,
      inViewport: tailRect ? tailRect.bottom > 0 && tailRect.top < window.innerHeight && tailRect.height > 0 : false,
    };
    if (finalToken && !tailDom.lastTokenVisible) failures.push(`last delta token (${finalToken}) not in final segment DOM (${finalRowId}) at finalize`);

    // Fixed-pool cache-growth evidence (target mode only): read the
    // EXISTING public subagent-history store entries (tabKey -> messages)
    // the fixture seeded and production ingest grows. Report per-touched-
    // scope entry counts and the maximum over cached scopes. No new
    // counters/state and no fabricated counts: a missing entry reports
    // null. Default mode reports enabled:false.
    const targetPoolLedger: any = expected.targetPool ?? null;
    let targetCacheGrowth: any = { enabled: false };
    if (targetPoolLedger?.enabled) {
      const bucket: Record<string, any> = (state as any).subagentHistory?.[config.sessionId] ?? {};
      const perScope: Record<string, { messages: number | null; context: number | null }> = {};
      for (const root of targetPoolLedger.scopeIds ?? []) {
        const entry = bucket[root] ?? null;
        perScope[root] = entry
          ? { messages: Array.isArray(entry.messages) ? entry.messages.length : null, context: Array.isArray(entry.context) ? entry.context.length : null }
          : { messages: null, context: null };
      }
      const cached = new Set<string>(targetPoolLedger.cachedScopeIds ?? []);
      const entryCount = (root: string) => {
        const entry = bucket[root] ?? null;
        return entry && Array.isArray(entry.messages) ? entry.messages.length : null;
      };
      const cachedCounts = (targetPoolLedger.cachedScopeIds ?? [])
        .map(entryCount)
        .filter((n: number | null): n is number => typeof n === "number");
      const touchedCounts = (targetPoolLedger.touchedScopeIds ?? [])
        .map(entryCount)
        .filter((n: number | null): n is number => typeof n === "number");
      targetCacheGrowth = {
        enabled: true,
        requested: targetPoolLedger.requested,
        scopeIds: targetPoolLedger.scopeIds ?? [],
        cachedScopeIds: targetPoolLedger.cachedScopeIds ?? [],
        touchedScopeIds: targetPoolLedger.touchedScopeIds ?? [],
        cacheHitRatio: targetPoolLedger.cacheHitRatio ?? null,
        totalTouches: targetPoolLedger.totalTouches ?? 0,
        perScope,
        maxCachedHistoryEntries: cachedCounts.length ? Math.max(...cachedCounts) : null,
        maxTouchedHistoryEntries: touchedCounts.length ? Math.max(...touchedCounts) : null,
        note: "renderer-only cache-growth pressure on legacy fixture scopes; NOT real Runtime concurrency; fixture segment states unchanged (seg0/1 completed, seg2 running)",
      };
      const scopeSet = new Set<string>(targetPoolLedger.scopeIds ?? []);
      for (const root of targetPoolLedger.touchedScopeIds ?? []) {
        if (!scopeSet.has(root)) failures.push(`target pool touch escaped scopeIds: ${root}`);
      }
      void cached;
    }

    // Observed Turns figures (snapshot predicates actually stamped this
    // run): report the real maximum reached; never claim a >1000 crossing
    // the fixture arithmetic cannot produce (see producer-model tests).
    let maxTurnsObserved: number | null = null;
    let turnsOver1000 = 0;
    for (const rec of records.values()) {
      if (rec.kind !== "task-snapshot" || !rec.expectText) continue;
      const n = Number(rec.expectText.replace(/^Turns /, "").replaceAll(",", ""));
      if (!Number.isFinite(n)) continue;
      if (maxTurnsObserved === null || n > maxTurnsObserved) maxTurnsObserved = n;
      if (n >= 1000) turnsOver1000 += 1;
    }

    const dockPresent = Boolean(host.querySelector(".subagent-dock"));
    if (dockPresent) failures.push("subagent dock still present after terminal agent_end");

    if (missingSeqs.length > 0) failures.push(`missing seqs (first ${missingSeqs.length}): ${missingSeqs.join(",")}`);
    if (!terminalHandled) failures.push("terminal agent_end never handled");
    if (drainedAtWallMs === null) failures.push("drain timeout: store did not stamp all events within drainTimeoutMs");
    if (errors.length > 0) failures.push(`renderer errors: ${errors.slice(0, 5).join(" | ")}`);
  return {
    failures,
    tailHash,
    tailContent,
    mainMessageChecks,
    snapshotChecks,
    childChecks,
    lastTaskDom,
    tailDom,
    targetCacheGrowth,
    maxTurnsObserved,
    turnsOver1000,
    dockPresent,
    rotationLedger,
  };
}
