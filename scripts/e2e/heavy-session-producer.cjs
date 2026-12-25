"use strict";
/**
 * Deterministic event producer for the heavy-session benchmark.
 *
 * Runs in the Electron main process (required by the isolated benchmark
 * main.cjs). It only constructs synthetic AgentEvent envelopes; it never
 * touches the renderer store directly. Delivery is main -> preload IPC ->
 * renderer harness -> production `handleAgentEvent`.
 *
 * Event kinds (weights from config.mix, percentages summing to 100):
 *   delta         message_update on the streaming tail row (text-heavy arm)
 *   task-start    tool_start Task on a live chain (new card at the tail)
 *   task-snapshot tool_end Task running snapshot on a live call (metrics fold)
 *   child-end     message_end for a child row under a live Task call
 *
 * Each payload carries a per-event DOM predicate descriptor
 * ({seq, kind, token, rowId, expectText}) so the renderer sampler can stamp
 * DOM-visible times without re-deriving producer intent. `expectText` is a
 * string the target row's textContent must contain; null means the kind has
 * no reliable main-transcript DOM predicate (child ends fold under the Task
 * card) and the renderer records DOM-visible as not-applicable for it.
 *
 * Opt-in multi-message rotation (`config.mainMessageDeltas > 0`, CLI
 * `--main-message-deltas N`, default 0 = legacy single-tail mode): the
 * fixture tail is main-minus message 1 (turn `heavy-turn-1`). After N main
 * deltas on the current segment the producer enqueues the real lifecycle
 * boundary through the same envelope/IPC/handler path: `message_end`
 * (full bounded segment content, status complete) -> `turn_end` ->
 * `message_start` (synthetic user follow-up row) -> `turn_start` (next
 * `heavy-turn-<k>`) -> `message_start` (next assistant row). Boundary
 * events consume consecutive global seqs and rate slots like any other
 * event; Task/child streams and histories are untouched. `beginFinish()`
 * enqueues the final `message_end`+`turn_end` for the open segment and
 * `drainPending()` returns queued payloads so stop/drain never loses a
 * boundary. Default mode enqueues nothing and emits byte-identical
 * payloads (no boundary kinds, fixed tail/turn ids).
 *
 * Opt-in fixed target pool (`config.targetDispatches`, CLI
 * `--target-dispatches N`, default 0 = legacy selection over all live
 * tasks): snapshot/child-end events then pick only among the first N
 * fixture chains (their historical latest calls). The long arm uses
 * N=10 with cachedTabs=12, so every touch lands on a cached scope and
 * that scope's renderer history grows. This is renderer-only
 * cache-growth pressure on legacy fixture scopes — NOT 10 real
 * concurrent Runtimes, and fixture segment states stay as authored
 * (seg0/1 completed, seg2 running). task-start is forbidden in this
 * mode (a different growth axis): the producer throws rather than
 * silently dropping new tasks. Default mode consumes RNG exactly as
 * before (one pick per snapshot/child-end) and stays byte-identical.
 *
 * Test reference model for snapshot predicates: the production card renders
 * CHAIN-level figures (turns/toolCalls summed over every reported segment of
 * the delegation chain), not the segment-level value placed on one
 * tool_end. This producer therefore keeps a small explicit model seeded from
 * the fixture's known chain metadata (segment baselines + chain title):
 * per chain, the latest reported turns per segment call; a snapshot replaces
 * its segment's entry and the expected display text is the chain sum. The
 * model is derived only from fixture/producer-known values — it never reads
 * production output, imports the production fold, or is reverse-derived from
 * the DOM. Envelope/store figures stay segment-level (store checks unchanged).
 * Child ends do not move the Turns figure: this run's snapshots always carry
 * context+usage, so child usage never becomes the displayed spend either.
 *
 * Stable per-segment delegation identity (mint-once contract): the runtime
 * mints a delegationId ONCE per admitted Task execution segment and every
 * running snapshot of that segment re-serializes the same delegationId +
 * startedAt (plus resumedFrom naming the predecessor segment for a resume).
 * This producer mirrors that exactly: a live task's identity is fixed when
 * the segment is seeded (historical fixture segment) or at its task-start
 * (hs segment), and repeated task-snapshots on the same call reuse it.
 * Only a new task-start mints a new identity, and that segment's
 * resumedFrom (and its task-start resume arg) names its predecessor
 * segment on the same chain. The pre-fix producer minted
 * `${root}-hs${seq}` on every snapshot, making each snapshot look like a
 * brand-new segment to the renderer index and forcing a structural rebuild
 * no real running delegate produces; results from that wire form are not
 * comparable to this contract and are not rewritten.
 *
 * Wire-form divergence (retained deliberately): real running snapshots are
 * emitted as `message_end` carrying the settled Task row
 * (progressSnapshotEvent via settledDelegationMessage), while this
 * producer's task-snapshot kind remains a `tool_end` surrogate. Keeping the
 * surrogate bounds this fix to the identity axis; switching to the real
 * message_end would additionally change the renderer projection path
 * (projectMessageEnd/upsert and live tool-start lifetime vs
 * completeLiveToolMessage) and final-state expectations, which is a
 * separate bounded change if ever wanted. The surrogate's details match
 * the runtime summary's identity fields; the event-type difference is a
 * documented divergence, not an equivalence claim.
 */

function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over UTF-16 code units; renderer recomputes over the stored tail. */
function fnv1a(text, hash) {
  let h = hash >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const AT = "2026-09-01T00:00:00.000Z";
const AT_MS = Date.parse(AT);

function padTo(text, bytes) {
  if (text.length >= bytes) return text;
  return text + "x".repeat(bytes - text.length);
}

/**
 * @param config resolved config (see heavy-session-config.mjs)
 * @param fixtureMeta {sessionId, tailId, chains: [{root, latestCallId, latestDelegation}]}
 */
function createProducer(config, fixtureMeta) {
  const mix = config?.mix;
  if (
    !mix ||
    !Number.isFinite(mix.delta) ||
    !Number.isFinite(mix.taskStart) ||
    !Number.isFinite(mix.taskSnapshot) ||
    !Number.isFinite(mix.childEnd) ||
    mix.delta + mix.taskStart + mix.taskSnapshot + mix.childEnd <= 0
  ) {
    throw new Error(
      "heavy-session producer: config.mix must provide numeric delta/taskStart/taskSnapshot/childEnd summing > 0; got " +
        JSON.stringify(config?.mix ?? null),
    );
  }
  if (!Number.isFinite(config.seed) || !Number.isFinite(config.deltaBytes)) {
    throw new Error("heavy-session producer: config.seed and config.deltaBytes must be finite numbers");
  }
  const sessionId = fixtureMeta.sessionId;
  const rng = mulberry32(config.seed);
  let seq = 0;
  let snapshotCounter = 0;
  let taskStartCounter = 0;
  let tailHash = 0x811c9dc5;
  let tailLength = 0;
  let deltaCount = 0;
  let lastDeltaToken = null;
  const counts = {};
  // Live Task calls snapshot/child events may target, oldest first.
  // Each live task carries its segment-fixed identity (delegationId,
  // startedAt, resumedFrom) minted/seeded once; snapshots reuse it verbatim.
  // Historical identity comes from fixture-known metadata (latest* fields,
  // else the latest segment's meta, else the legacy AT_MS/no-predecessor
  // defaults unit fixtures and probes rely on).
  function historicalIdentity(chain) {
    const seg = (chain.segments ?? []).find((x) => x.callId === chain.latestCallId);
    return {
      delegation: seg?.delegationId ?? chain.latestDelegation,
      startedAt: chain.latestStartedAt ?? seg?.startedAt ?? AT_MS,
      resumedFrom: chain.latestResumedFrom ?? seg?.resumedFrom ?? undefined,
    };
  }
  const liveTasks = [];
  const initialChains = fixtureMeta.chains.slice(0, Math.max(1, config.concurrency));
  for (const chain of initialChains) {
    liveTasks.push({
      callId: chain.latestCallId,
      root: chain.root,
      ...historicalIdentity(chain),
      description: chain.latestDescription,
      historical: true,
    });
  }
  // Predecessor delegation per chain root for hs task-starts: seeded lazily
  // from the chain's historical latest segment, then advanced to each new
  // hs segment so continuations resume their immediate predecessor.
  const lastDelegationByRoot = new Map();
  function predecessorOf(chain) {
    if (!lastDelegationByRoot.has(chain.root)) {
      lastDelegationByRoot.set(chain.root, historicalIdentity(chain).delegation);
    }
    return lastDelegationByRoot.get(chain.root);
  }
  // Fixed-pool validation (producer-side fail-closed mirror of the CLI
  // config guard; direct API callers get the same refusal).
  const rawTarget = config.targetDispatches ?? 0;
  if (!Number.isInteger(rawTarget) || rawTarget < 0) {
    throw new Error(`heavy-session producer: targetDispatches must be a non-negative integer (0 = legacy all-live selection); got ${rawTarget}`);
  }
  const targetDispatches = rawTarget;
  if (targetDispatches > fixtureMeta.chains.length) {
    throw new Error(`heavy-session producer: targetDispatches (${targetDispatches}) exceeds fixture chains (${fixtureMeta.chains.length})`);
  }
  if (targetDispatches > 0 && mix.taskStart > 0) {
    throw new Error(`heavy-session producer: targetDispatches ${targetDispatches} requires mix.taskStart = 0 (got ${mix.taskStart}); fixed-pool mode never silently excludes new tasks`);
  }
  const cachedTabsCount = Number.isFinite(config.cachedTabs) ? Math.max(0, Math.floor(config.cachedTabs)) : 0;
  const targetTasks = targetDispatches > 0
    ? fixtureMeta.chains.slice(0, targetDispatches).map((chain) => ({
        callId: chain.latestCallId,
        root: chain.root,
        ...historicalIdentity(chain),
        description: chain.latestDescription,
        historical: true,
      }))
    : [];
  const targetTouches = new Map(); // root -> {callId, snapshots, childEnds}
  function recordTargetTouch(task, kind) {
    if (targetDispatches === 0 || !task) return;
    let ledger = targetTouches.get(task.root);
    if (!ledger) {
      ledger = { callId: task.callId, snapshots: 0, childEnds: 0 };
      targetTouches.set(task.root, ledger);
    }
    if (kind === "task-snapshot") ledger.snapshots += 1;
    else ledger.childEnds += 1;
  }
  const lastSnapshotByCall = new Map();
  // Test reference model (see header): root -> {title, reported: Map<callId,
  // turns>}. Seeded from fixture-known segment baselines; metas without
  // segments (unit-test fixtures) seed empty, contributing 0 per segment
  // until that segment itself reports.
  const countFormatter = new Intl.NumberFormat("en-US");
  const chainModels = new Map();
  for (const chain of fixtureMeta.chains) {
    const reported = new Map();
    for (const seg of chain.segments ?? []) reported.set(seg.callId, seg.turns);
    chainModels.set(chain.root, { title: chain.title ?? null, reported });
  }
  function chainModel(root) {
    let m = chainModels.get(root);
    if (!m) {
      m = { title: null, reported: new Map() };
      chainModels.set(root, m);
    }
    return m;
  }
  function chainTurnsOf(root) {
    let sum = 0;
    for (const v of chainModel(root).reported.values()) sum += v;
    return sum;
  }
  function formatCount(n) {
    return countFormatter.format(n);
  }
  // Every child-end actually generated, in seq order, with the exact content
  // and usage placed on the wire. expectedFinalState surfaces these so the
  // renderer can verify each one against public store state (existence,
  // content, usage, parent, status) — no child event is exempt from checks.
  const generatedChildEnds = [];

  // Opt-in main-message rotation state. In default mode
  // (`mainMessageDeltas` unset/0) `segments` holds only the fixture tail
  // segment and no boundary is ever enqueued, so wire payloads are
  // byte-identical to the legacy single-tail producer.
  const rotationLimit = Number.isFinite(config.mainMessageDeltas) ? Math.floor(config.mainMessageDeltas) : 0;
  const rotation = rotationLimit > 0;
  const pendingQueue = [];
  let finishBegun = false;
  const segments = [
    {
      id: fixtureMeta.tailId,
      turnId: "heavy-turn-1",
      deltaCount: 0,
      bytes: 0,
      hash: 0x811c9dc5,
      firstSeq: null,
      lastSeq: null,
      lastToken: null,
      completed: false,
    },
  ];
  let currentSegment = segments[0];
  let currentText = ""; // rotation only; bounded by limit*deltaBytes
  function segmentIndex() { return segments.length; } // 1-based generation of current segment

  function pickLiveTask() {
    const pool = targetDispatches > 0 ? targetTasks : liveTasks;
    if (pool.length === 0) return null;
    return pool[Math.floor(rng() * pool.length)];
  }

  function envelope(event, turnId) {
    return { sessionId, turnId: turnId ?? currentSegment.turnId, ts: AT_MS, event };
  }

  function queuePayload(kind, rowId, seq, ev, extra, turnId) {
    pendingQueue.push({
      seq,
      kind,
      token: `HS${seq}`,
      rowId,
      expectText: null,
      ...extra,
      envelope: envelope(ev, turnId),
    });
  }

  // Real boundary for the current segment (rotation mode only): complete
  // the assistant message with its full accumulated content, close the
  // turn, persist a synthetic user follow-up row, open the next turn and
  // its assistant message. Seqs are reserved consecutively at enqueue
  // time; `next()` returns queued payloads before generating new kinds.
  function enqueueRotationBoundary() {
    const seg = currentSegment;
    const nextIndex = segments.length + 1;
    const usage = { inputTokens: 1000 + seg.bytes, outputTokens: seg.deltaCount, totalTokens: 1000 + seg.bytes + seg.deltaCount };
    seq += 1;
    queuePayload("message-end", seg.id, seq, {
      type: "message_end",
      message: { id: seg.id, role: "assistant", content: currentText, createdAt: AT, status: "complete", usage },
    }, { expectText: seg.lastToken });
    seg.completed = true;
    seg.usage = usage;
    seq += 1;
    queuePayload("turn-end", seg.id, seq, { type: "turn_end" });
    const userId = `${sessionId}-hs-user-${nextIndex}`;
    seq += 1;
    queuePayload("user-followup", userId, seq, {
      type: "message_start",
      message: { id: userId, role: "user", content: ` HS${seq} followup`, createdAt: AT, status: "complete" },
    }, { expectText: `HS${seq}` });
    seq += 1;
    queuePayload("turn-start", seg.id, seq, { type: "turn_start" }, {}, `heavy-turn-${nextIndex}`);
    const nextId = `${sessionId}-hs-main-${nextIndex}`;
    seq += 1;
    queuePayload("message-start", nextId, seq, {
      type: "message_start",
      message: { id: nextId, role: "assistant", content: "", createdAt: AT, status: "streaming" },
    }, {}, `heavy-turn-${nextIndex}`);
    segments.push({
      id: nextId,
      turnId: `heavy-turn-${nextIndex}`,
      deltaCount: 0,
      bytes: 0,
      hash: 0x811c9dc5,
      firstSeq: null,
      lastSeq: null,
      lastToken: null,
      completed: false,
    });
    currentSegment = segments[segments.length - 1];
    currentText = "";
  }

  function nextDelta(currentSeq) {
    const token = `HS${currentSeq}`;
    const text = padTo(` ${token}`, Math.max(8, config.deltaBytes));
    tailHash = fnv1a(text, tailHash);
    tailLength += text.length;
    deltaCount += 1;
    lastDeltaToken = token;
    // Segment accounting mirrors the global tail accumulators segment by
    // segment; in default mode there is exactly one segment (the fixture
    // tail), so these values coincide with tailHash/tailLength/deltaCount.
    currentSegment.hash = fnv1a(text, currentSegment.hash);
    currentSegment.bytes += text.length;
    currentSegment.deltaCount += 1;
    if (currentSegment.firstSeq === null) currentSegment.firstSeq = currentSeq;
    currentSegment.lastSeq = currentSeq;
    currentSegment.lastToken = token;
    if (rotation) currentText += text;
    const payload = {
      seq: currentSeq,
      kind: "delta",
      token,
      rowId: currentSegment.id,
      expectText: token,
      envelope: envelope({
        type: "message_update",
        stream: "delta",
        deltaText: text,
        message: { id: currentSegment.id, role: "assistant", content: "", createdAt: AT, status: "streaming" },
      }),
    };
    if (rotation && currentSegment.deltaCount >= rotationLimit) enqueueRotationBoundary();
    return payload;
  }

  function nextTaskStart(currentSeq) {
    const chain = initialChains[taskStartCounter % initialChains.length];
    taskStartCounter += 1;
    const callId = `${sessionId}-hs-task-${currentSeq}`;
    const description = `HS${currentSeq} audit`;
    const delegation = `${chain.root}-hs${currentSeq}`;
    const resumedFrom = predecessorOf(chain);
    lastDelegationByRoot.set(chain.root, delegation);
    liveTasks.push({
      callId,
      root: chain.root,
      delegation,
      // Synthetic segment clock: distinct per hs segment, fixed for its life.
      startedAt: AT_MS + currentSeq,
      resumedFrom,
      description,
      historical: false,
    });
    // Reference model: the new hs segment starts unreported (absent
    // contributes 0 to its chain sum until its first snapshot lands).
    chainModel(chain.root);
    // Bound the target pool: snapshots aim at recent live calls.
    while (liveTasks.length > Math.max(4, config.concurrency) * 4) liveTasks.shift();
    return {
      seq: currentSeq,
      kind: "task-start",
      token: `HS${currentSeq}`,
      rowId: callId,
      expectText: description,
      // A fresh hs card renders its chain title at start; once snapshots land
      // it shows its own description. Either fixture-known string, seen at
      // any sample, proves DOM appearance.
      expectTextAny: chainModel(chain.root).title ? [chainModel(chain.root).title] : [],
      envelope: envelope({
        type: "tool_start",
        toolCallId: callId,
        toolName: "Task",
        args: {
          agent: "auditor",
          description,
          task: "synthetic heavy-session brief",
          resume: resumedFrom,
        },
      }),
    };
  }

  function snapshotTurns() {
    // Segment-level turns/toolCalls stay below 1000; the chain sum the card
    // displays can still cross 1000 once sibling baselines add in, which is
    // why the predicate formats with the same grouping the card uses.
    const turns = 100 + (snapshotCounter % 800);
    const toolCalls = 200 + (snapshotCounter % 700);
    snapshotCounter += 1;
    return { turns, toolCalls };
  }

  function nextTaskSnapshot(currentSeq) {
    const task = pickLiveTask();
    if (!task) return nextDelta(currentSeq);
    recordTargetTouch(task, "task-snapshot");
    const { turns, toolCalls } = snapshotTurns();
    // Mint-once: reuse the segment identity fixed at seed/task-start.
    const delegationId = task.delegation;
    lastSnapshotByCall.set(task.callId, {
      turns,
      toolCalls,
      seq: currentSeq,
      delegationId,
      startedAt: task.startedAt,
      ...(task.resumedFrom ? { resumedFrom: task.resumedFrom } : {}),
    });
    // Reference model update: this segment's latest reported turns replace
    // its entry; the card displays the chain sum (fixture baselines for
    // sibling segments + every hs segment that has reported so far).
    chainModel(task.root).reported.set(task.callId, turns);
    const chainTurns = chainTurnsOf(task.root);
    return {
      seq: currentSeq,
      kind: "task-snapshot",
      token: `HS${currentSeq}`,
      rowId: task.callId,
      // Supersession entity = chain root: sibling cards of this chain render
      // the same chain-sum figure, so a later observed snapshot on any card
      // of the chain proves this seq's state was replaced in DOM.
      entityId: task.root,
      expectText: `Turns ${formatCount(chainTurns)}`,
      envelope: envelope({
        type: "tool_end",
        toolCallId: task.callId,
        result: {
          details: {
            delegationId,
            agent: "auditor",
            status: "running",
            startedAt: task.startedAt,
            ...(task.resumedFrom ? { resumedFrom: task.resumedFrom } : {}),
            turns,
            toolCalls,
            contextTokens: 40_000 + (currentSeq % 5000),
            usage: { inputTokens: 1000 + currentSeq, outputTokens: 200, totalTokens: 1200 + currentSeq },
          },
        },
      }),
    };
  }

  function nextChildEnd(currentSeq) {
    const task = pickLiveTask();
    if (!task) return nextDelta(currentSeq);
    recordTargetTouch(task, "child-end");
    const token = `HS${currentSeq}`;
    const childId = `${task.callId}-hschild-${currentSeq}`;
    const content = padTo(` ${token} childend`, Math.max(16, config.deltaBytes));
    const usage = { inputTokens: 300 + currentSeq, outputTokens: 60, totalTokens: 360 + currentSeq };
    generatedChildEnds.push({
      seq: currentSeq,
      childId,
      parentCallId: task.callId,
      token,
      content,
      // Snapshot-copy: the recorded oracle must not alias the wire object,
      // or a downstream mutation (fault injection) would rewrite the oracle.
      usage: { ...usage },
      parentHistorical: task.historical,
    });
    return {
      seq: currentSeq,
      kind: "child-end",
      token,
      rowId: childId,
      callId: task.callId,
      // Child rows fold under the Task card in the main transcript; there is
      // no reliable main-surface DOM-time predicate (DOM n/a in the timing
      // stages). Their store final state is still fully checked at finalize.
      expectText: null,
      envelope: envelope({
        type: "message_end",
        message: {
          id: childId,
          role: "assistant",
          content,
          createdAt: AT,
          parentToolCallId: task.callId,
          agentName: "auditor",
          status: "complete",
          usage,
        },
      }),
    };
  }

  function pickKind() {
    const roll = rng() * 100;
    let acc = 0;
    for (const [kind, limit] of [
      ["delta", mix.delta],
      ["task-start", mix.taskStart],
      ["task-snapshot", mix.taskSnapshot],
      ["child-end", mix.childEnd],
    ]) {
      acc += limit;
      if (roll < acc) return kind;
    }
    return "delta";
  }

  function next() {
    if (pendingQueue.length > 0) {
      const queued = pendingQueue.shift();
      counts[queued.kind] = (counts[queued.kind] ?? 0) + 1;
      return queued;
    }
    seq += 1;
    const kind = pickKind();
    let payload;
    if (kind === "task-start") payload = nextTaskStart(seq);
    else if (kind === "task-snapshot") payload = nextTaskSnapshot(seq);
    else if (kind === "child-end") payload = nextChildEnd(seq);
    else payload = nextDelta(seq);
    counts[payload.kind] = (counts[payload.kind] ?? 0) + 1;
    return payload;
  }

  /** Rotation mode: complete the open segment (message_end + turn_end)
   *  exactly once so drain never leaves a streaming tail behind. No-op in
   *  default mode (legacy terminal leaves the tail row streaming). */
  function beginFinish() {
    if (!rotation || finishBegun) return;
    finishBegun = true;
    const seg = currentSegment;
    const usage = { inputTokens: 1000 + seg.bytes, outputTokens: seg.deltaCount, totalTokens: 1000 + seg.bytes + seg.deltaCount };
    seq += 1;
    queuePayload("message-end", seg.id, seq, {
      type: "message_end",
      message: { id: seg.id, role: "assistant", content: currentText, createdAt: AT, status: "complete", usage },
    }, { expectText: seg.lastToken });
    seg.completed = true;
    seg.usage = usage;
    seq += 1;
    queuePayload("turn-end", seg.id, seq, { type: "turn_end" });
  }

  /** Next queued boundary payload, or null. The runner drains these after
   *  the rate loop stops (bounded: <=5) before sending the terminal. */
  function drainPending() {
    if (pendingQueue.length === 0) return null;
    const queued = pendingQueue.shift();
    counts[queued.kind] = (counts[queued.kind] ?? 0) + 1;
    return queued;
  }

  function terminal() {
    seq += 1;
    return {
      seq,
      kind: "terminal",
      token: `HS${seq}`,
      rowId: fixtureMeta.tailId,
      expectText: null,
      envelope: envelope({ type: "agent_end", messageIds: [] }),
    };
  }

  function expectedFinalState() {
    // Every snapshot actually generated this run, final value per call —
    // historical targets AND hs-task calls created by this run. The renderer
    // store-checks each one's turns/toolCalls in toolResult.details.
    const snapshots = {};
    for (const [callId, value] of lastSnapshotByCall) {
      snapshots[callId] = value;
    }
    const live = liveTasks.filter((task) => !task.historical);
    const lastTask = live.length > 0 ? live[live.length - 1] : null;
    const lastTaskSnapshot = lastTask ? lastSnapshotByCall.get(lastTask.callId) ?? null : null;
    return {
      events: seq - 1,
      tailHash: tailHash >>> 0,
      tailLength,
      deltaCount,
      lastDeltaToken,
      // Every child-end actually generated (seq order) with recorded wire
      // content/usage/parent for store-final verification.
      childEnds: generatedChildEnds.map((c) => ({ ...c, usage: { ...c.usage } })),
      lastTask: lastTask
        ? {
            callId: lastTask.callId,
            delegationId: lastTask.delegation,
            startedAt: lastTask.startedAt,
            ...(lastTask.resumedFrom ? { resumedFrom: lastTask.resumedFrom } : {}),
            description: lastTask.description,
            turns: lastTaskSnapshot ? lastTaskSnapshot.turns : null,
            // Chain-level display contract (reference model): the card shows
            // the chain's earliest description as its title and the chain-sum
            // Turns. chainTurns is the model sum for the last task's chain at
            // finalize time (later sibling snapshots included).
            chainTitle: chainModel(lastTask.root).title,
            chainTurns: chainTurnsOf(lastTask.root),
          }
        : null,
      snapshots,
      counts,
      // Fixed-pool ledger: requested C, the pool scope ids (first C
      // fixture chains), which of them were actually touched, per-scope
      // snapshot/child-end counts, and the cache-hit ratio (touches to
      // the first-cachedTabs scopes / all scope touches). C (pool size)
      // is never D (total dispatches). Disabled mode reports empty ids.
      targetPool: (() => {
        const cachedScopeIds = fixtureMeta.chains.slice(0, cachedTabsCount).map((c) => c.root);
        const cachedSet = new Set(cachedScopeIds);
        const touchesByScope = {};
        let totalTouches = 0;
        let cachedTouches = 0;
        for (const [root, ledger] of targetTouches) {
          const total = ledger.snapshots + ledger.childEnds;
          touchesByScope[root] = { callId: ledger.callId, snapshots: ledger.snapshots, childEnds: ledger.childEnds, total };
          totalTouches += total;
          if (cachedSet.has(root)) cachedTouches += total;
        }
        return {
          enabled: targetDispatches > 0,
          requested: targetDispatches,
          scopeIds: targetTasks.map((task) => task.root),
          cachedScopeIds,
          touchedScopeIds: [...targetTouches.keys()],
          touchesByScope,
          totalTouches,
          cachedTouches,
          cacheHitRatio: totalTouches > 0 ? cachedTouches / totalTouches : null,
        };
      })(),
      // Main-message segments in generation order. `completed` means the
      // segment received its terminal message_end (status complete) on
      // the wire. Default mode: exactly one entry for the fixture tail
      // with completed=false — accurate, not a stale ledger: the legacy
      // stream never sends message_end for the tail, and the store row
      // remains status "streaming" after agent_end (verified in the
      // default quick run's mainMessageChecks.storeStatus). The field
      // was introduced with the segment ledger; no legacy field carries
      // this meaning, so nothing pre-existing is redefined. Rotation
      // mode: every completed segment plus the
      // final open/completed segment, each with its own bounded-body hash
      // so the renderer verifies EVERY segment's full content, not only
      // the last. `generation` is the segment count (message generations
      // emitted this run, fixture tail = generation 1).
      mainMessages: segments.map((seg) => ({
        id: seg.id,
        turnId: seg.turnId,
        generation: segments.indexOf(seg) + 1,
        firstSeq: seg.firstSeq,
        lastSeq: seg.lastSeq,
        deltaCount: seg.deltaCount,
        bytes: seg.bytes,
        hash: seg.hash >>> 0,
        lastToken: seg.lastToken,
        completed: seg.completed,
        ...(seg.usage ? { usage: { ...seg.usage } } : {}),
      })),
      rotation: rotation
        ? {
            enabled: true,
            deltasPerMessage: rotationLimit,
            boundaries: segments.filter((seg) => seg.completed).length,
            generation: segments.length,
            maxSegmentBytes: Math.max(...segments.map((seg) => seg.bytes)),
            segmentBodyCapBytes: rotationLimit * Math.max(8, config.deltaBytes),
          }
        : { enabled: false, deltasPerMessage: 0, boundaries: 0, generation: 1, maxSegmentBytes: tailLength, segmentBodyCapBytes: null },
    };
  }

  return { next, terminal, expectedFinalState, beginFinish, drainPending, get seq() { return seq; } };
}

module.exports = { createProducer, fnv1a, mulberry32, AT, AT_MS };
