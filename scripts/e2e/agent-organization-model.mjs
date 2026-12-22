// Scripted loopback model for the agent-organization product E2E.
//
// One OpenAI-compatible SSE endpoint is the only model boundary. Which
// agent is "speaking" is recovered from the wire, never from test-side
// state: the definition pin is the request model id, and the persona
// marker in the system prompt is the backstop when a session-level model
// choice overrides the pin. Tool calls are issued by content state
// machine over the request history (the same discipline as
// scripts/e2e-context-causal-order.mjs), so no request count is assumed.
//
// The pure `decide(record)` function is exported so `--check` can drive
// the whole scenario scripts against synthetic requests without Electron.
import assert from "node:assert/strict";
import { createServer } from "node:http";

import {
  AGENTS,
  ALL_MODEL_IDS,
  FIXTURE_CONTENT_MARKER,
  MARKERS,
  MODEL_IDS,
} from "./agent-organization-contract.mjs";
import { waitFor } from "./wait.mjs";

const M = MARKERS;
const CALL = {
  taskNexusS1: "org-call-s1-task-nexus",
  taskInspectorViaNexus: "org-call-s1-task-inspector-via-nexus",
  taskWaitNexusS1: "org-call-s1-wait-nexus",
  taskInspectorDirectS1: "org-call-s1-task-inspector-direct",
  taskWaitInspectorDirectS1: "org-call-s1-wait-inspector-direct",
  readS1: "org-call-s1-read",
  readS2: "org-call-s2-read",
  readS5: "org-call-s5-read",
  taskInspectorS6: "org-call-s6-task-inspector",
  taskWaitS6: "org-call-s6-wait",
  readS6: "org-call-s6-read",
  taskListS4: "org-call-s4-tasklist",
  /** Held open so the hierarchy dock can be observed mid-run (S1). */
  dockHold: "org-call-s1-dock-hold",
};

/** Fixture hold label for the S1 dock-observation window. */
export const DOCK_HOLD_LABEL = CALL.dockHold;

/** Hold label for the deep-chain leaf read (S7/S8): the leaf's Read call stream
 *  is held open so the runner can observe/control the live chain. */
export const CHAIN_HOLD_LABEL = "org-call-chain-hold";

/** Count structured image parts anywhere in a recorded request's messages. */
export function imagePartCount(record) {
  let count = 0;
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (value.type === "image_url" || value.type === "image" || value.type === "input_image" || value.image_url) {
      count += 1;
    }
    for (const item of Object.values(value)) visit(item);
  };
  visit(record.messages ?? []);
  return count;
}

export function requestHasImagePart(record) {
  return imagePartCount(record) > 0;
}

/** Wire text of one request, flattened for marker assertions. */
export function requestText(record) {
  return JSON.stringify(record.messages ?? []);
}

export function toolNames(record) {
  return (record.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
}

export function hasTool(record, name) {
  return toolNames(record).includes(name);
}

/** Correlate tool results to their calls (results carry no name on wire). */
export function toolResults(record, name) {
  const nameByCallId = new Map();
  for (const m of record.messages ?? []) {
    for (const c of m.tool_calls ?? []) {
      if (c?.id) nameByCallId.set(c.id, c.function?.name ?? c.name);
    }
  }
  return (record.messages ?? [])
    .filter((m) => m.role === "tool")
    .filter((m) => !name || nameByCallId.get(m.tool_call_id ?? m.toolCallId) === name)
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
}

/** Number of tool results correlated to calls of `name` (started receipts count too). */
export function countToolResults(record, name) {
  const nameByCallId = new Map();
  for (const m of record.messages ?? []) {
    for (const c of m.tool_calls ?? []) {
      if (c?.id) nameByCallId.set(c.id, c.function?.name ?? c.name);
    }
  }
  return (record.messages ?? []).filter(
    (m) => m.role === "tool" && (!name || nameByCallId.get(m.tool_call_id ?? m.toolCallId) === name),
  ).length;
}

/** Wire text of the offered tool definitions (catalog surface of a turn). */

/**
 * Delegation outcomes settle through TaskWait results (the Task call itself
 * only returns a started receipt), so completion markers live in the union
 * of Task and TaskWait tool results.
 */
export function delegationResults(record) {
  return `${toolResults(record, "Task")}\n${toolResults(record, "TaskWait")}`;
}
export function toolsText(record) {
  return JSON.stringify(record.tools ?? []);
}

// ---------------------------------------------------------------------------
// Parameterized deep chain (S7/S8/S9). One linear chain
//   org-main -> org-nexus -> org-link-a -> org-link-b -> org-leaf
// driven by persona/brief markers only — no per-layer hand-written branches.
// Each layer's brief carries ONLY its own brief marker; its synthesis marker
// is returned upward and quoted exactly once by the layer above. The leaf is
// the only layer with Read; everyone else delegates down exactly one edge.
// ---------------------------------------------------------------------------
export const CHAIN = {
  root: "ORG-CHAIN-ROOT",
  holdBrief: "ORG-CHAIN-HOLD",
  steerBrief: "ORG-CHAIN-STEER",
  stopBrief: "ORG-CHAIN-STOP-TARGET",
  stopBranchBrief: "ORG-CHAIN-STOP-BRANCH",
  imageBrief: "ORG-CHAIN-IMAGE",
  imageText: "ORG-CHAIN-IMAGE-TEXT",
  imageDone: "ORG-CHAIN-IMAGE-DONE",
  layers: [
    { id: AGENTS.main.id, persona: "ORG-MAIN-PERSONA", pin: MODEL_IDS.mainPin },
    { id: AGENTS.nexus.id, persona: "ORG-NEXUS-PERSONA", pin: MODEL_IDS.nexusPin },
    { id: "org-link-a", persona: "ORG-LINK-A-PERSONA", pin: "org-model-link-a" },
    { id: "org-link-b", persona: "ORG-LINK-B-PERSONA", pin: "org-model-link-b" },
    { id: "org-leaf", persona: "ORG-LEAF-PERSONA", pin: "org-model-leaf" },
  ],
};
CHAIN.layers.forEach((layer, index) => {
  layer.depth = index;
  layer.brief = `ORG-CHAIN-BRIEF-${index}`;
  layer.synth = `ORG-CHAIN-SYNTH-${index}`;
  layer.child = CHAIN.layers[index + 1] ?? null;
});
// S8b sibling: a second leaf under link-b, used only by the dock-control
// stop scenario so "sibling continues" is observable beside the stopped leaf.
export const CHAIN_SIBLING = {
  id: "org-leaf-sib",
  persona: "ORG-LEAF-SIB-PERSONA",
  pin: "org-model-leaf-sib",
  brief: "ORG-CHAIN-BRIEF-SIB",
  synth: "ORG-CHAIN-SYNTH-SIB",
  report: "ORG-CHAIN-LEAF-SIB-REPORT",
};
export const CHAIN_LEAF_REPORT = "ORG-CHAIN-LEAF-REPORT";
export const CHAIN_FINAL = "ORG-CHAIN-FINAL";
export const CHAIN_ALL_MODELS = CHAIN.layers.map((l) => l.pin).concat(CHAIN_SIBLING.pin);

function chainLayerOf(record) {
  const text = requestText(record);
  const byPersona = CHAIN.layers.find((l) => text.includes(l.persona));
  if (byPersona) return byPersona;
  if (text.includes(CHAIN_SIBLING.persona)) return { ...CHAIN_SIBLING, depth: 4, child: null, siblingLeaf: true };
  return CHAIN.layers.find((l) => l.pin === record.model) ?? null;
}

function personaOf(record) {
  const text = requestText(record);
  if (text.includes("ORG-MAIN-PERSONA")) return "main";
  if (text.includes("ORG-NEXUS-PERSONA")) return "nexus";
  if (text.includes("ORG-INSPECTOR-PERSONA")) return "inspector";
  if (text.includes("ORG-WRITER-PERSONA")) return "writer";
  return null;
}

const pinPersona = (modelId) => {
  if (modelId === MODEL_IDS.mainPin) return "main";
  if (modelId === MODEL_IDS.nexusPin) return "nexus";
  if (modelId === MODEL_IDS.inspectorPin) return "inspector";
  return null;
};

/**
 * The scenario state machine. Returns one of:
 *   { text }                                  — plain assistant reply
 *   { calls: [{id,name,args}] }               — tool calls
 *   { calls, holdLabel } / { text, holdLabel }— reply whose stream is held
 *                                               until release(holdLabel)
 */
export function createOrganizationScript() {
  function decide(record) {
    const text = requestText(record);
    const persona = personaOf(record) ?? pinPersona(record.model);

    // ---- Parameterized deep chain (S7/S8/S9), one linear chain driven by
    //      the layer persona + that layer's own brief marker. Must precede
    //      the older scenario blocks (reopened-session histories could
    //      otherwise match an earlier marker first).
    {
      const layer = chainLayerOf(record);
      const isSiblingLeaf = Boolean(layer?.siblingLeaf);
      const ownBrief = isSiblingLeaf ? CHAIN_SIBLING.brief : layer?.brief;
      const inChain = layer && (text.includes(CHAIN.root) || (ownBrief && text.includes(ownBrief)) || text.includes(CHAIN.imageText));
      if (inChain) {
        // S9 image continuation (leaf only): once the continued request
        // carries both the image text and an image part, answer with the
        // image-done marker. History keeps the image in later requests,
        // so this stays stable across the follow-up turns.
        if (layer.child === null && !isSiblingLeaf && text.includes(CHAIN.imageText)) {
          if (requestHasImagePart(record)) return { text: `${CHAIN.imageDone} ${CHAIN_LEAF_REPORT}` };
          return { text: `${CHAIN.imageDone} (no-image-part)` };
        }
        // Sibling leaf (S8b): reads nothing, reports its own marker.
        if (isSiblingLeaf) {
          return { text: `${CHAIN_SIBLING.report} ${CHAIN_SIBLING.synth}` };
        }
        // Deep leaf: read the fixture (held stream when the brief asks for
        // the control window), then report. A steer text in history is
        // quoted so the runner can prove it reached this layer.
        if (layer.child === null) {
          if (toolResults(record, "Read").includes(FIXTURE_CONTENT_MARKER)) {
            const steerEcho = text.includes("ORG-CHAIN-STEER-TEXT") ? " steered=ORG-CHAIN-STEER-TEXT" : "";
            return { text: `${CHAIN_LEAF_REPORT} ${FIXTURE_CONTENT_MARKER}${steerEcho}` };
          }
          const read = { calls: [{ id: "org-call-chain-read", name: "Read", args: { path: "fixture-note.md" } }] };
          if (text.includes(CHAIN.holdBrief) || text.includes(CHAIN.steerBrief) || text.includes(CHAIN.stopBrief) || text.includes(CHAIN.stopBranchBrief)) {
            return { ...read, holdLabel: CHAIN_HOLD_LABEL };
          }
          return read;
        }
        // Coordinator layer (incl. root): settle via Task/TaskWait, then
        // synthesize upward quoting the child's marker exactly once.
        const results = delegationResults(record);
        const child = layer.child;
        const childDone = isSiblingLeaf
          ? results.includes(CHAIN_SIBLING.report)
          : results.includes(child.synth) || (child.child === null && results.includes(CHAIN_LEAF_REPORT));
        const stopSignal = /was aborted|was stopped|"status":\s*"(aborted|stopped)"/.test(results) || results.includes("ORG-CHAIN-STOPPED");
        // Upward synthesis enumerates, from the delegation RESULTS actually
        // present, this layer's marker plus every deeper marker + the leaf
        // report — each exactly once, so the root final carries the whole
        // chain's markers without inventing any that never arrived.
        const downMarkers = CHAIN.layers
          .slice(layer.depth + 1, -1)
          .map((l) => l.synth)
          .filter((marker) => results.includes(marker));
        if (results.includes(CHAIN_LEAF_REPORT)) downMarkers.push(CHAIN_LEAF_REPORT);
        if (results.includes(CHAIN_SIBLING.synth)) downMarkers.push(CHAIN_SIBLING.synth);
        const upward = (extra) => [
          ...(layer.depth === 0 ? [CHAIN_FINAL] : [layer.synth]),
          ...downMarkers,
          // A stop settled below keeps its marker travelling upward so the
          // root final names it even when an intermediate layer's own
          // synthesis already arrived (S8b fan-out).
          ...(results.includes("ORG-CHAIN-STOPPED") ? ["ORG-CHAIN-STOPPED"] : []),
          ...extra,
        ].filter((part, i, all) => all.indexOf(part) === i).join(" ");
        if (childDone && !(stopSignal && !results.includes(child.synth) && child.child !== null)) {
          return { text: upward([]) };
        }
        if (stopSignal && !childDone && !(layer.id === "org-link-b" && text.includes(CHAIN.stopBrief) && !results.includes(CHAIN_SIBLING.report))) {
          // Stopped child settled without a synthesis to quote; pass the
          // stop upward once (root final names it too). The S8b fan-out
          // parent waits for its sibling report first (guard above).
          return { text: upward(["ORG-CHAIN-STOPPED"]) };
        }
        // S8b parent (link-b in the stop scenario) fans out to both leaves
        // sequentially: the held leaf first, then the sibling. This must be
        // decided before the generic TaskWait (which would wait on the
        // leaf's started receipt instead of issuing the sibling Task), and
        // settlement above must not fire while the sibling is still owed.
        const fansOut = text.includes(CHAIN.stopBrief) && layer.id === "org-link-b";
        const sibOwed = fansOut && !results.includes(CHAIN_SIBLING.report);
        const leafOwed = fansOut && !results.includes(CHAIN_LEAF_REPORT) && !stopSignal;
        if (fansOut && results.includes(CHAIN_SIBLING.report) && results.includes(CHAIN_SIBLING.synth) && (results.includes(CHAIN_LEAF_REPORT) || stopSignal)) {
          return { text: upward(["ORG-CHAIN-STOPPED"]) };
        }
        if (toolResults(record, "Task")) {
          if (fansOut && sibOwed && countToolResults(record, "Task") === 1 && !results.includes(CHAIN_SIBLING.report)) {
            // Leaf started (receipt only) and sibling not yet dispatched:
            // dispatch the sibling now; waiting happens on the next turn.
            // Only while the leaf has not settled (no report yet).
            if (!results.includes(CHAIN_LEAF_REPORT)) {
              return {
                calls: [{
                  id: "org-call-chain-task-sib",
                  name: "Task",
                  args: { agent: CHAIN_SIBLING.id, description: "Report as sibling leaf", task: `${CHAIN_SIBLING.brief} ${CHAIN.stopBrief}` },
                }],
              };
            }
          }
          if (fansOut && leafOwed && results.includes(CHAIN_SIBLING.report) && countToolResults(record, "Task") >= 2) {
            return { calls: [{ id: `org-call-chain-wait-${layer.depth}`, name: "TaskWait", args: {} }] };
          }
          return { calls: [{ id: `org-call-chain-wait-${layer.depth}`, name: "TaskWait", args: {} }] };
        }
        if (!hasTool(record, "Task")) {
          return { text: upward(["(no delegation tool offered)"]) };
        }
        if (fansOut && countToolResults(record, "Task") === 0) {
          return {
            calls: [{
              id: "org-call-chain-task-leaf",
              name: "Task",
              args: { agent: child.id, description: "Read the fixture note (chain leaf)", task: `${child.brief} ${CHAIN.stopBrief}` },
            }],
          };
        }
        // Control markers propagate only when the layer's own brief asked
        // for them (hold/steer/stop windows); a plain chain run (S9) keeps
        // the leaf's Read unheld.
        const controlMarkers = [CHAIN.holdBrief, CHAIN.steerBrief, CHAIN.stopBrief, CHAIN.stopBranchBrief]
          .filter((marker) => text.includes(marker));
        return {
          calls: [{
            id: `org-call-chain-task-${layer.depth}`,
            name: "Task",
            args: {
              agent: child.id,
              description: `Chain step ${child.id}`,
              task: [child.brief, ...controlMarkers].join(" "),
            },
          }],
        };
      }
    }

    // ---- S4 (disabled phase): runs in the REOPENED S1 session after an
    //      app restart, so the flattened history still carries the S1
    //      markers; this guard must win over the S1 block below. Audit F2
    //      (management vs creation): disabling the intermediate removes it
    //      from NEW dispatch candidates, but the management family
    //      (TaskList/TaskWait/TaskStop) over already-created direct
    //      subordinates stays. So the root first lists its historical
    //      direct subordinates with TaskList (only when offered and not yet
    //      answered in this turn), then reports reachability computed from
    //      the candidates actually offered on the wire -- never from the
    //      mere presence of the Task tool.
    if (text.includes(M.s4Disabled)) {
      const offered = toolsText(record);
      const nexusReachable = offered.includes(AGENTS.nexus.id);
      const management = ["TaskList", "TaskWait", "TaskStop"].filter((n) => hasTool(record, n));
      if (!toolResults(record, "TaskList") && hasTool(record, "TaskList")) {
        return { calls: [{ id: CALL.taskListS4, name: "TaskList", args: {} }] };
      }
      return {
        text: `${M.s4DisabledFinal} nexusReachable=${nexusReachable} management=${management.join("+") || "none"} taskList=${toolResults(record, "TaskList") ? "answered" : "unavailable"}`,
      };
    }

    // ---- S1: Main -> Nexus -> Inspector (real Read), result up each layer.
    // Root also delegates straight to Inspector (one level jump). Completion
    // markers are read from TOOL RESULTS only: the root's own Task briefs
    // carry the synth marker string, so flattened history text would lie.
    // Sequence per delegation mirrors production: Task (started receipt)
    // -> TaskWait -> completed result carrying the child's report.
    // Leaves never see the root prompt, so the briefs themselves also open
    // the S1 block; persona decides the speaker within it.
    if (text.includes(M.s1Root) || text.includes(M.s1NexusBrief) || text.includes(M.s1DirectBrief)) {
      if (persona === "inspector") {
        if (toolResults(record, "Read").includes(FIXTURE_CONTENT_MARKER)) {
          const report = { text: `${M.s1InspectorReport} ${FIXTURE_CONTENT_MARKER}` };
          // Via-Nexus report: hold the stream open so the runner can observe
          // the still-running hierarchy in the dock before nexus settles.
          if (text.includes(M.s1NexusBrief)) return { ...report, holdLabel: CALL.dockHold };
          return report;
        }
        if (hasTool(record, "Read")) {
          return {
            calls: [{ id: CALL.readS1, name: "Read", args: { path: "fixture-note.md" } }],
          };
        }
        return { text: `${M.s1InspectorReport} without-read-tool` };
      }
      if (persona === "nexus") {
        if (delegationResults(record).includes(M.s1InspectorReport)) {
          return { text: `${M.s1NexusSynth} ${M.s1InspectorReport}` };
        }
        if (toolResults(record, "Task")) {
          return { calls: [{ id: CALL.taskWaitNexusS1, name: "TaskWait", args: {} }] };
        }
        return {
          calls: [
            {
              id: CALL.taskInspectorViaNexus,
              name: "Task",
              args: { agent: AGENTS.inspector.id, description: "Read the fixture note", task: M.s1NexusBrief },
            },
          ],
        };
      }
      // Root speaker (main pin or session override model).
      const taskResults = delegationResults(record);
      const nexusDone = taskResults.includes(M.s1NexusSynth);
      // The nexus synthesis quotes the inspector report, so the direct path
      // has only settled once the report appears in a second completion.
      const directDone = taskResults.split(M.s1InspectorReport).length - 1 >= 2;
      const taskResultCount = countToolResults(record, "Task");
      if (nexusDone && directDone) {
        return { text: `${M.s1MainFinal} nexus=${M.s1NexusSynth} direct=${M.s1InspectorReport}` };
      }
      if (!hasTool(record, "Task")) {
        return { text: `${M.s1MainFinal} (no delegation tool offered)` };
      }
      if (!nexusDone) {
        if (taskResultCount > 0) {
          return { calls: [{ id: CALL.taskWaitNexusS1, name: "TaskWait", args: {} }] };
        }
        return {
          calls: [
            {
              id: CALL.taskNexusS1,
              name: "Task",
              args: { agent: AGENTS.nexus.id, description: "Coordinate the fixture read", task: `${M.s1NexusSynth} ${M.s1Root} ${M.rootOnly}` },
            },
          ],
        };
      }
      // Nexus settled; the direct one-level jump to Inspector is still owed.
      if (taskResultCount >= 2) {
        return { calls: [{ id: CALL.taskWaitInspectorDirectS1, name: "TaskWait", args: {} }] };
      }
      return {
        calls: [
          {
            id: CALL.taskInspectorDirectS1,
            name: "Task",
            args: { agent: AGENTS.inspector.id, description: "Read the fixture note directly", task: M.s1DirectBrief },
          },
        ],
      };
    }

    // ---- S2: user starts org-inspector directly; it reads the file itself.
    if (text.includes(M.s2Inspector)) {
      if (toolResults(record, "Read").includes(FIXTURE_CONTENT_MARKER)) {
        return { text: `${M.s2Report} ${FIXTURE_CONTENT_MARKER}` };
      }
      if (hasTool(record, "Read")) {
        return { calls: [{ id: CALL.readS2, name: "Read", args: { path: "fixture-note.md" } }] };
      }
      return { text: `${M.s2Report} without-read-tool` };
    }

    // ---- S3: user starts zero-tool org-writer; it must finish with no tools.
    if (text.includes(M.s3Writer)) {
      return { text: `${M.s3Done} answered from the brief alone` };
    }

    if (text.includes(M.s4Enabled)) {
      if (persona === "inspector") {
        if (toolResults(record, "Read").includes(FIXTURE_CONTENT_MARKER)) {
          return { text: `${M.s1InspectorReport} ${FIXTURE_CONTENT_MARKER}` };
        }
        return { calls: [{ id: CALL.readS1, name: "Read", args: { path: "fixture-note.md" } }] };
      }
      if (persona === "nexus") {
        if (delegationResults(record).includes(M.s1InspectorReport)) return { text: `${M.s1NexusSynth} ${M.s1InspectorReport}` };
        if (toolResults(record, "Task")) return { calls: [{ id: CALL.taskWaitNexusS1, name: "TaskWait", args: {} }] };
        return {
          calls: [
            {
              id: CALL.taskInspectorViaNexus,
              name: "Task",
              args: { agent: AGENTS.inspector.id, description: "Read the fixture note", task: M.s1NexusBrief },
            },
          ],
        };
      }
      if (delegationResults(record).includes(M.s1NexusSynth)) return { text: `${M.s4EnabledFinal} ${M.s1NexusSynth}` };
      if (toolResults(record, "Task")) return { calls: [{ id: CALL.taskWaitNexusS1, name: "TaskWait", args: {} }] };
      return {
        calls: [
          {
            id: CALL.taskNexusS1,
            name: "Task",
            args: { agent: AGENTS.nexus.id, description: "Coordinate again", task: `${M.s1NexusSynth} ${M.s4Enabled}` },
          },
        ],
      };
    }

    // ---- S5: dangling parent. Root cannot reach Inspector through the
    //      missing parent; the user can still start Inspector directly.
    if (text.includes(M.s5Dangling)) {
      return { text: `${M.s5DanglingFinal} inspectorOffered=${text.includes(AGENTS.inspector.id)} taskTool=${hasTool(record, "Task")}` };
    }
    if (text.includes(M.s5Direct)) {
      if (toolResults(record, "Read").includes(FIXTURE_CONTENT_MARKER)) {
        return { text: `${M.s5DirectReport} ${FIXTURE_CONTENT_MARKER}` };
      }
      if (hasTool(record, "Read")) {
        return { calls: [{ id: CALL.readS5, name: "Read", args: { path: "fixture-note.md" } }] };
      }
      return { text: `${M.s5DirectReport} without-read-tool` };
    }

    // ---- S6: root session model explicitly overridden (org-model-override).
    //      Delegates keep their definition pins. Leaves never see the root
    //      prompt, so the brief marker itself also opens this block (same
    //      contract as the S1 briefs above): the Inspector's wire text is
    //      the s6Brief task alone and never carries s6Model.
    if (text.includes(M.s6Model) || text.includes(M.s6Brief)) {
      if (persona === "inspector") {
        if (toolResults(record, "Read").includes(FIXTURE_CONTENT_MARKER)) {
          return { text: `${M.s6InspectorReport} ${FIXTURE_CONTENT_MARKER}` };
        }
        return { calls: [{ id: CALL.readS6, name: "Read", args: { path: "fixture-note.md" } }] };
      }
      if (persona === "nexus") {
        if (delegationResults(record).includes(M.s6InspectorReport)) return { text: `${M.s6InspectorReport} via nexus` };
        if (toolResults(record, "Task")) return { calls: [{ id: CALL.taskWaitS6, name: "TaskWait", args: {} }] };
        return {
          calls: [
            {
              id: CALL.taskInspectorS6,
              name: "Task",
              args: { agent: AGENTS.inspector.id, description: "Read the fixture note", task: M.s6Brief },
            },
          ],
        };
      }
      if (delegationResults(record).includes(M.s6InspectorReport)) return { text: `${M.s6MainFinal} ${M.s6InspectorReport}` };
      if (toolResults(record, "Task")) return { calls: [{ id: CALL.taskWaitS6, name: "TaskWait", args: {} }] };
      if (hasTool(record, "Task")) {
        return {
          calls: [
            {
              id: CALL.taskNexusS1,
              name: "Task",
              args: { agent: AGENTS.nexus.id, description: "Coordinate the read", task: `${M.s6Model} ${M.s6Brief}` },
            },
          ],
        };
      }
      return { text: `${M.s6MainFinal} (no delegation tool offered)` };
    }

    // Fallthrough: a plain echo keeps an unexpected request visible instead
    // of hanging the turn.
    return { text: "ORG-FIXTURE-FALLTHROUGH" };
  }
  return { decide };
}

/**
 * The SSE fixture server. Records every request with its wire model, tool
 * names, and flattened messages so the runner asserts on actual provider
 * requests (model pins, leaf isolation, per-layer consumption).
 */
export function createOrganizationModelFixture() {
  const requests = [];
  const failures = [];
  const held = new Map(); // label -> finish()
  const armedHolds = new Set(); // labels armed for the next matching reply
  let seq = 0;
  const script = createOrganizationScript();

  function sse(res, model, delta, finish) {
    res.write(
      `data: ${JSON.stringify({
        id: `org-${++seq}`,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    );
  }

  function reply(res, record, action) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const finish = () => {
      sse(res, record.model, {}, action.calls?.length ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    };
    if (action.calls?.length) {
      sse(res, record.model, {
        role: "assistant",
        tool_calls: action.calls.map((c, index) => ({
          index,
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
        })),
      }, null);
    } else {
      sse(res, record.model, { role: "assistant", content: action.text ?? "Finished" }, null);
    }
    if (action.holdLabel && armedHolds.has(action.holdLabel)) {
      armedHolds.delete(action.holdLabel);
      held.set(action.holdLabel, finish);
      res.on("close", () => held.delete(action.holdLabel));
    } else {
      finish();
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: ALL_MODEL_IDS.map((id) => ({ id, object: "model" })) }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      const record = {
        index: requests.length,
        at: Date.now(),
        model: payload.model,
        tools: payload.tools ?? [],
        messages: payload.messages ?? [],
      };
      requests.push(record);
      reply(res, record, script.decide(record));
    } catch (error) {
      failures.push(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    }
  });

  return {
    server,
    requests,
    failures,
    baseUrl: null,
    async listen() {
      await new Promise((done) => server.listen(0, "127.0.0.1", done));
      this.baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
      return this.baseUrl;
    },
    armHold(label) {
      armedHolds.add(label);
    },
    isHeld(label) {
      return held.has(label);
    },
    release(label) {
      const finish = held.get(label);
      assert(finish, `fixture hold ${label} is not open`);
      held.delete(label);
      finish();
    },
    /** Condition sync on recorded requests (never an arbitrary sleep). */
    async waitForRequest(predicate, label, timeoutMs = 90_000, fromIndex = 0) {
      let found = null;
      await waitFor(
        () => {
          found = requests.slice(fromIndex).find(predicate) ?? null;
          return Boolean(found);
        },
        timeoutMs,
        label,
      );
      return found;
    },
    modelsSince(index) {
      return requests.slice(index).map((r) => r.model);
    },
    requestsSince(index) {
      return requests.slice(index);
    },
    async close() {
      for (const finish of held.values()) {
        try { finish(); } catch { /* closing */ }
      }
      held.clear();
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done)).catch(() => undefined);
    },
  };
}

/** Synthetic-request self-check used by the runner's `--check` mode. */
export function checkOrganizationScript() {
  const { decide } = createOrganizationScript();
  const sys = (persona) => [{ role: "system", content: persona }];
  const user = (content) => ({ role: "user", content });
  const assistantCalls = (calls) => ({
    role: "assistant",
    content: "",
    tool_calls: calls.map((c) => ({ id: c.id, function: { name: c.name } })),
  });
  const toolResult = (callId, content) => ({ role: "tool", tool_call_id: callId, content });

  // S1 root first turn delegates to nexus, offering Task alongside zero
  // ordinary tools (tools [] is a coordinator, not a dead end).
  const s1Root = decide({
    model: MODEL_IDS.mainPin,
    tools: [{ function: { name: "Task" } }],
    messages: [...sys("ORG-MAIN-PERSONA"), user(`${M.s1Root} ${M.rootOnly}`)],
  });
  assert.equal(s1Root.calls?.[0]?.name, "Task", "S1 root delegates first");
  assert.equal(s1Root.calls?.[0]?.args.agent, AGENTS.nexus.id, "S1 root delegates to nexus");

  // Nexus delegates to inspector with its own brief, never the root token.
  const nexusTurn = decide({
    model: MODEL_IDS.nexusPin,
    tools: [{ function: { name: "Task" } }],
    messages: [...sys("ORG-NEXUS-PERSONA"), user(s1Root.calls[0].args.task)],
  });
  assert.equal(nexusTurn.calls?.[0]?.args.agent, AGENTS.inspector.id, "S1 nexus delegates to inspector");
  assert.ok(!nexusTurn.calls[0].args.task.includes(M.rootOnly), "nexus brief carries no root-only token");

  // Inspector with no tool result reads; with the result it reports.
  const readTurn = decide({
    model: MODEL_IDS.inspectorPin,
    tools: [{ function: { name: "Read" } }],
    messages: [...sys("ORG-INSPECTOR-PERSONA"), user(M.s1NexusBrief)],
  });
  assert.equal(readTurn.calls?.[0]?.name, "Read", "S1 inspector reads first");
  const reportTurn = decide({
    model: MODEL_IDS.inspectorPin,
    tools: [{ function: { name: "Read" } }],
    messages: [
      ...sys("ORG-INSPECTOR-PERSONA"),
      user(M.s1NexusBrief),
      assistantCalls(readTurn.calls),
      toolResult(CALL.readS1, FIXTURE_CONTENT_MARKER),
    ],
  });
  assert.ok(reportTurn.text?.includes(M.s1InspectorReport), "S1 inspector reports after read");

  // S3 writer answers with zero tools offered.
  const writerTurn = decide({
    model: MODEL_IDS.default,
    tools: [],
    messages: [...sys("ORG-WRITER-PERSONA"), user(M.s3Writer)],
  });
  assert.ok(writerTurn.text?.includes(M.s3Done), "S3 writer finishes tool-less");

  // S6: root on the override model still delegates (persona backstop);
  // a nexus turn on its pin keeps its own brief.
  const s6Root = decide({
    model: MODEL_IDS.override,
    tools: [{ function: { name: "Task" } }],
    messages: [...sys("ORG-MAIN-PERSONA"), user(M.s6Model)],
  });
  assert.equal(s6Root.calls?.[0]?.args.agent, AGENTS.nexus.id, "S6 overridden root delegates to nexus");

  // S1 root full sequence: Task(nexus) -> started receipt -> TaskWait ->
  // synth in Task result -> Task(inspector direct) -> receipt -> TaskWait ->
  // direct report in Task results -> final. Completion is judged on tool
  // results, never on the root's own brief text (which carries the marker).
  const rootHist = [...sys("ORG-MAIN-PERSONA"), user(`${M.s1Root} ${M.rootOnly}`)];
  const rootTools = [{ function: { name: "Task" } }, { function: { name: "TaskWait" } }];
  const rec = (messages) => ({ model: MODEL_IDS.mainPin, tools: rootTools, messages });
  rootHist.push(assistantCalls(s1Root.calls));
  rootHist.push(toolResult(CALL.taskNexusS1, "started delegation to org-nexus"));
  const wait1 = decide(rec(rootHist));
  assert.equal(wait1.calls?.[0]?.name, "TaskWait", "S1 root waits after nexus start receipt");
  rootHist.push(assistantCalls(wait1.calls));
  rootHist.push(toolResult(CALL.taskWaitNexusS1, `${M.s1NexusSynth} ${M.s1InspectorReport}`));
  const direct = decide(rec(rootHist));
  assert.equal(direct.calls?.[0]?.name, "Task", "S1 root then delegates directly");
  assert.equal(direct.calls?.[0]?.args.agent, AGENTS.inspector.id, "S1 root direct target is inspector");
  rootHist.push(assistantCalls(direct.calls));
  rootHist.push(toolResult(CALL.taskInspectorDirectS1, "started delegation to org-inspector"));
  const wait2 = decide(rec(rootHist));
  assert.equal(wait2.calls?.[0]?.name, "TaskWait", "S1 root waits after direct start receipt");
  rootHist.push(assistantCalls(wait2.calls));
  rootHist.push(toolResult(CALL.taskWaitInspectorDirectS1, `${M.s1InspectorReport} ${FIXTURE_CONTENT_MARKER}`));
  const fin = decide(rec(rootHist));
  assert.ok(fin.text?.includes(M.s1MainFinal), "S1 root final after both paths settle");
  assert.ok(!fin.holdLabel, "S1 root final is not held (dock hold lives on the inspector report)");

  // Via-nexus inspector report carries the dock hold; direct does not.
  assert.equal(reportTurn.holdLabel, CALL.dockHold, "S1 via-nexus inspector report holds for dock observation");

  // S4 (F2 management-vs-creation): with Nexus disabled for new dispatch,
  // the root first lists historical direct subordinates via TaskList; once
  // answered it reports nexusReachable=false (no nexus id among offered
  // candidates) while the management family remains available. Audit 1:
  // every Task call above addresses its target by stable agent id, never
  // by display name (asserted per-call throughout this check).
  const s4list = decide({
    model: MODEL_IDS.mainPin,
    tools: [{ function: { name: "Task" } }, { function: { name: "TaskList" } }, { function: { name: "TaskWait" } }],
    messages: [...sys("ORG-MAIN-PERSONA"), user(M.s4Disabled)],
  });
  assert.equal(s4list.calls?.[0]?.name, "TaskList", "S4 root lists historical subordinates first");
  const s4off = decide({
    model: MODEL_IDS.mainPin,
    tools: [{ function: { name: "Task" } }, { function: { name: "TaskList" } }, { function: { name: "TaskWait" } }],
    messages: [
      ...sys("ORG-MAIN-PERSONA"),
      user(M.s4Disabled),
      assistantCalls(s4list.calls),
      toolResult(CALL.taskListS4, `direct subordinates: ${AGENTS.nexus.id}, ${AGENTS.inspector.id}`),
    ],
  });
  assert.ok(s4off.text?.includes(M.s4DisabledFinal), "S4 disabled final after TaskList answer");
  assert.ok(s4off.text?.includes("nexusReachable=false"), "S4 disabled nexus absent from offered dispatch candidates");
  assert.ok(s4off.text?.includes("management=TaskList+TaskWait"), "S4 management family remains offered");
  assert.ok(s4off.text?.includes("taskList=answered"), "S4 historical direct subordinates were listable");
  const s5 = decide({
    model: MODEL_IDS.mainPin,
    tools: [{ function: { name: "Task" } }],
    messages: [...sys("ORG-MAIN-PERSONA"), user(M.s5Dangling)],
  });
  assert.ok(s5.text?.includes(M.s5DanglingFinal) && s5.text?.includes("inspectorOffered=false"), "S5 dangling parent offers no inspector");

  // Parameterized chain (S7/S8/S9): drive every layer synthetically down
  // and up. Each coordinator delegates exactly one edge (its own child id,
  // its own brief only); the upward text at each layer enumerates only
  // markers that arrived in delegation results.
  const chainTools = [{ function: { name: "Task" } }, { function: { name: "TaskWait" } }];
  const chainRec = (persona, pin, messages, tools = chainTools) => ({ model: pin, tools, messages });
  const runLayer = (layer, briefText, downResult) => {
    const hist = [...sys(layer.persona), user(briefText)];
    const first = decide(chainRec(layer.persona, layer.pin, hist));
    if (layer.child === null) {
      assert.equal(first.calls?.[0]?.name, "Read", `chain leaf ${layer.id} reads before reporting`);
      if (briefText.includes(CHAIN.holdBrief)) {
        assert.equal(first.holdLabel, CHAIN_HOLD_LABEL, "chain leaf Read carries the control hold when the brief asks for it");
      }
      hist.push(assistantCalls(first.calls), toolResult(first.calls[0].id, FIXTURE_CONTENT_MARKER));
      const reported = decide(chainRec(layer.persona, layer.pin, hist, [{ function: { name: "Read" } }]));
      assert.ok(reported.text?.includes(CHAIN_LEAF_REPORT), "chain leaf reports the fixture content upward");
      return reported.text;
    }
    assert.equal(first.calls?.[0]?.name, "Task", `chain layer ${layer.id} delegates first`);
    assert.equal(first.calls?.[0]?.args.agent, layer.child.id, `chain layer ${layer.id} delegates exactly one edge to ${layer.child.id}`);
    assert.ok(first.calls[0].args.task.includes(layer.child.brief), `chain brief for ${layer.child.id} carries its own marker`);
    for (const other of CHAIN.layers) {
      if (other !== layer.child) {
        assert.ok(!first.calls[0].args.task.includes(other.brief), `chain brief for ${layer.child.id} hides ${other.id}'s marker`);
      }
    }
    hist.push(assistantCalls(first.calls), toolResult(first.calls[0].id, "started delegation"));
    const waiting = decide(chainRec(layer.persona, layer.pin, hist));
    assert.equal(waiting.calls?.[0]?.name, "TaskWait", `chain layer ${layer.id} waits after the start receipt`);
    hist.push(assistantCalls(waiting.calls), toolResult(waiting.calls[0].id, downResult));
    const settled = decide(chainRec(layer.persona, layer.pin, hist));
    return settled.text;
  };
  // Bottom-up: each layer receives its own brief (the root receives the
  // chain root prompt), delegates/reads, and returns upward text that the
  // layer above consumes as its delegation result.
  let upResult = null;
  for (let i = CHAIN.layers.length - 1; i >= 0; i -= 1) {
    const layer = CHAIN.layers[i];
    const brief = i === 0 ? `${CHAIN.root} ${CHAIN.holdBrief}` : `${layer.brief} ${CHAIN.holdBrief}`;
    const result = runLayer(layer, brief, upResult);
    upResult = result;
    if (i === 0) {
      assert.ok(result?.includes(CHAIN_FINAL), "chain root final present at the top of the synthetic chain");
      for (const marker of [...CHAIN.layers.slice(1, -1).map((l) => l.synth), CHAIN_LEAF_REPORT]) {
        assert.equal(result.split(marker).length - 1, 1, `root final carries ${marker} exactly once`);
      }
    }
  }
  // S8b fan-out shape: link-b's first Task targets the leaf (held), never
  // the sibling; the sibling is dispatched from the start-receipt turn.
  const linkB = CHAIN.layers[3];
  const fanFirst = decide(chainRec(linkB.persona, linkB.pin, [...sys(linkB.persona), user(`${linkB.brief} ${CHAIN.stopBrief}`)]));
  assert.equal(fanFirst.calls?.[0]?.args?.agent, "org-leaf", "S8b link-b dispatches the held leaf first");
  // S9 image: the leaf answers image-done only with a structured image part.
  const imageRec = chainRec("ORG-LEAF-PERSONA", "org-model-leaf", [
    ...sys("ORG-LEAF-PERSONA"),
    user(CHAIN.imageText),
  ]);
  assert.ok(decide(imageRec).text?.includes("(no-image-part)"), "S9 leaf without an image part does not claim the image");
  const withImage = chainRec("ORG-LEAF-PERSONA", "org-model-leaf", [
    ...sys("ORG-LEAF-PERSONA"),
    { role: "user", content: [{ type: "text", text: CHAIN.imageText }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] },
  ]);
  assert.ok(decide(withImage).text?.includes(CHAIN.imageDone), "S9 leaf with an image_url part answers image-done");
  assert.equal(requestHasImagePart(withImage), true, "image part detection sees image_url parts");
  assert.equal(requestHasImagePart(imageRec), false, "image part detection stays false without parts");
  return { checks: ["s1-root", "s1-root-sequence", "s1-nexus", "s1-inspector-read", "s1-inspector-report", "s1-dock-hold", "s3-writer", "s4-disabled-wire", "s4-tasklist", "s5-dangling-wire", "s6-root", "chain-parameterized", "chain-s8b-fanout", "chain-image-part"] };
}
