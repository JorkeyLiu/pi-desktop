import assert from "node:assert/strict";

// Deterministic loopback model for E2E-SUBAGENT-child-reads-parent-conversation
// (ADR 0350 / spec 03-runtime §5f.4). It replaces only the model service; the
// parent runtime, Task delegation, and the child-only ReadParentConversation
// tool are the real agent-runtime code. No real provider or account is used.
//
// Script:
//  - parent model: first turn delegates with a neutral Task brief that never
//    mentions the parent conversation or the marker. Task returns a running
//    delegation id immediately, so the next parent turn converges through
//    TaskWait on that id; only the TaskWait result (the delivery-acceptance
//    boundary) carries the child's report. Any injected completion message
//    in parent-bound messages is recorded as state.parentCompletionText.
//  - child model: first turn discovers ReadParentConversation (via ToolSearch
//    only if the tool is deferred) and calls it with no arguments; after the
//    tool result it reports the marker it found in the returned user message,
//    or CHILD_REPORT_MARKER_NOT_FOUND when the marker never arrived.
// The marker exists only in the parent's current user message, so the child
// can surface it solely by way of the tool result.
//
// Pending tool calls are tracked per call id: parent and child turns
// interleave (Task runs the child in the background while the parent
// continues), so a single pending slot would be overwritten by the child's
// calls before the parent's Task result is ever harvested.
export function readParentConversationModelFixture({ marker }) {
  assert.ok(marker, "fixture needs the parent user marker");
  const state = {
    errors: [],
    requests: [],
    parentToolNames: [],
    childToolNamesEver: [],
    parentTaskArgs: null,
    taskResultText: null,
    delegationId: null,
    taskWaitArgs: null,
    taskWaitCalls: 0,
    taskWaitResultText: null,
    parentCompletionText: null,
    parentCompletionMessages: [],
    toolResults: {},
    readParentCalls: 0,
    readParentResultRaw: null,
    readParentResult: null,
    childSawMarkerBeforeTool: false,
    childFinalText: null,
    toolSearchUsed: false,
  };
  const pendingById = new Map();
  const harvestedIds = new Set();
  const searchedTools = new Set();
  let parentStage = 0;
  let readParentCallId = null;
  let readParentDone = false;
  const toolText = (message) =>
    typeof message.content === "string"
      ? message.content
      : (message.content ?? []).map((item) => item.text ?? "").join("");
  const messageText = (message) =>
    typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
  const handler = async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "parent", object: "model" }, { id: "worker", object: "model" }] }));
        return;
      }
      let body = "";
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      const isChild = request.model === "worker";
      const toolNames = (request.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
      state.requests.push({ model: request.model, toolNames });
      if (!isChild && state.parentToolNames.length === 0) state.parentToolNames = toolNames;
      if (isChild) {
        for (const name of toolNames) {
          if (!state.childToolNamesEver.includes(name)) state.childToolNamesEver.push(name);
        }
      }
      // Harvest every pending tool result by call id, whichever model-bound
      // request carries it; ids are never overwritten by later calls.
      for (const item of request.messages) {
        if (item.role !== "tool" || !item.tool_call_id) continue;
        const name = pendingById.get(item.tool_call_id);
        if (!name || harvestedIds.has(item.tool_call_id)) continue;
        harvestedIds.add(item.tool_call_id);
        pendingById.delete(item.tool_call_id);
        const text = toolText(item);
        state.toolResults[name] = text;
        if (name === "Task") {
          state.taskResultText = text;
          const match = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
          if (match) state.delegationId = match[0];
        }
        if (name === "TaskWait") state.taskWaitResultText = text;
        if (name === "ReadParentConversation") {
          state.readParentResultRaw = text;
          readParentDone = true;
          try {
            state.readParentResult = JSON.parse(text);
          } catch {
            state.errors.push(`ReadParentConversation result is not JSON: ${text.slice(0, 200)}`);
          }
        }
      }
      if (!isChild) {
        // Record any injected completion message: marker-bearing parent-bound
        // content that is not the original user prompt itself.
        for (const item of request.messages) {
          if (item.role === "tool") continue;
          const text = messageText(item);
          if (text.includes(marker) && !text.includes("Project notes review")) {
            state.parentCompletionMessages.push(text.slice(0, 500));
            if (!state.parentCompletionText) state.parentCompletionText = text;
          }
        }
      }
      const base = {
        id: `readparent-fixture-${state.requests.length}`,
        object: "chat.completion.chunk",
        created: 1,
        model: request.model,
      };
      const emit = (delta, finish_reason = null) =>
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      const emitToolCall = (id, name, args) => {
        pendingById.set(id, name);
        emit({
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        });
        emit({}, "tool_calls");
      };
      const emitText = (text) => {
        emit({ role: "assistant", content: text });
        emit({}, "stop");
      };
      const emitToolSearch = (id, query) => {
        searchedTools.add(query);
        state.toolSearchUsed = true;
        emitToolCall(id, "ToolSearch", { query });
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!isChild) {
        if (parentStage === 0) {
          parentStage = 1;
          state.parentTaskArgs = {
            agent: "explorer",
            task: "Summarize the project notes in one line.",
          };
          emitToolCall("task-call-1", "Task", state.parentTaskArgs);
        } else if (parentStage === 1) {
          if (!toolNames.includes("TaskWait")) {
            if (toolNames.includes("ToolSearch") && !searchedTools.has("TaskWait")) {
              emitToolSearch("taskwait-search-1", "TaskWait");
            } else {
              state.errors.push(`TaskWait not offered to parent; tools=${toolNames.join(",")}`);
              parentStage = 2;
              emitText("PARENT_DONE_NO_TASKWAIT");
            }
          } else {
            parentStage = 2;
            state.taskWaitCalls += 1;
            state.taskWaitArgs = state.delegationId ? { delegationIds: [state.delegationId] } : {};
            emitToolCall("taskwait-call-1", "TaskWait", state.taskWaitArgs);
          }
        } else {
          const delivered =
            (state.taskWaitResultText ?? "").includes(marker) ||
            (state.parentCompletionText ?? "").includes(marker);
          emitText(delivered ? "PARENT_DONE" : "PARENT_DONE_NO_MARKER");
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      if (!readParentCallId && JSON.stringify(request.messages).includes(marker)) {
        state.childSawMarkerBeforeTool = true;
      }
      if (readParentDone) {
        const found = state.readParentResult?.messages?.some(
          (message) => message.role === "user" && typeof message.content === "string" && message.content.includes(marker),
        );
        state.childFinalText = found ? `CHILD_REPORT ${marker}` : "CHILD_REPORT_MARKER_NOT_FOUND";
        emitText(state.childFinalText);
        res.end("data: [DONE]\n\n");
        return;
      }
      if (!toolNames.includes("ReadParentConversation")) {
        if (toolNames.includes("ToolSearch") && !searchedTools.has("ReadParentConversation")) {
          emitToolSearch("readparent-search-1", "ReadParentConversation");
        } else {
          state.errors.push(`ReadParentConversation not offered to child; tools=${toolNames.join(",")}`);
          emitText("CHILD_TOOL_NOT_OFFERED");
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      readParentCallId = "readparent-call-1";
      state.readParentCalls += 1;
      emitToolCall(readParentCallId, "ReadParentConversation", {});
      res.end("data: [DONE]\n\n");
    } catch (error) {
      state.errors.push(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  };
  return { handler, state };
}

// Auto-resume variant (confirmed bug: synthetic completion/heartbeat rows
// recorded as plain parent user rows leak into a later delegate's window).
//  - parent turn 1: Task A (neutral brief), then plain-text stop, NO TaskWait.
//    A finishes reporting aMarker; the runtime must auto-wake the parent with
//    the automatic resume prompt (fresh user message, not a tool result).
//  - parent turn 2 (auto-resume): Task B (neutral brief), then TaskWait B.
//  - child A: text report only, never calls ReadParentConversation.
//  - child B: scripted tool-loop sequence — case-insensitive query, limit 51,
//    then offset paging via nextOffset — all through the real tool.
export function autoResumeReadParentModelFixture({ userMarker, delegateAMarker }) {
  assert.ok(userMarker && delegateAMarker, "fixture needs both markers");
  const RESUME_PREFIX = "The following subagents have finished";
  const state = {
    errors: [], requests: [], parentToolNames: [], childToolNamesEver: [],
    readParentSchema: null,
    parentTaskArgsA: null, parentTaskArgsB: null,
    delegationIds: [], taskWaitCalls: 0, taskWaitArgs: null, taskWaitResultText: null,
    taskWaitCallsBeforeAutoResume: null,
    parentEndedTurnWithoutTaskWait: false,
    autoResume: null, heartbeatSeen: false,
    childAFinalText: null, childAReadParentCalls: 0,
    childBSawUserMarkerBeforeTool: false, childBSawAMarkerBeforeTool: false,
    bCalls: [], childBFinalText: null,
  };
  const pendingById = new Map(); // id -> {name, args}
  const harvestedIds = new Set();
  const searchedTools = new Set();
  let parentStage = 0, childPhase = "A", bStep = 0, bDone = false;
  const toolText = (m) => typeof m.content === "string" ? m.content : (m.content ?? []).map((i) => i.text ?? "").join("");
  const msgText = (m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
  const handler = async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "parent", object: "model" }, { id: "worker", object: "model" }] }));
        return;
      }
      let body = "";
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      const isChild = request.model === "worker";
      const toolNames = (request.tools ?? []).map((t) => t.function?.name).filter(Boolean);
      state.requests.push({ model: request.model, toolNames });
      if (!isChild && state.parentToolNames.length === 0) state.parentToolNames = toolNames;
      if (isChild) {
        for (const n of toolNames) if (!state.childToolNamesEver.includes(n)) state.childToolNamesEver.push(n);
        const schemaTool = (request.tools ?? []).find((t) => t.function?.name === "ReadParentConversation");
        if (schemaTool && !state.readParentSchema) state.readParentSchema = schemaTool.function.parameters ?? null;
      }
      for (const item of request.messages) {
        if (item.role !== "tool" || !item.tool_call_id) continue;
        const pend = pendingById.get(item.tool_call_id);
        if (!pend || harvestedIds.has(item.tool_call_id)) continue;
        harvestedIds.add(item.tool_call_id); pendingById.delete(item.tool_call_id);
        const text = toolText(item);
        if (pend.name === "Task") {
          const m = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
          if (m) state.delegationIds.push(m[0]);
        }
        if (pend.name === "TaskWait") state.taskWaitResultText = text;
        if (pend.name === "ReadParentConversation") {
          let payload = null;
          try { payload = JSON.parse(text); } catch { state.errors.push(`B ReadParentConversation result not JSON: ${text.slice(0,200)}`); }
          state.bCalls.push({ args: pend.args, raw: text, payload });
        }
      }
      const base = { id: `autoresume-fixture-${state.requests.length}`, object: "chat.completion.chunk", created: 1, model: request.model };
      const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      const emitToolCall = (id, name, args) => { pendingById.set(id, { name, args }); emit({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }); emit({}, "tool_calls"); };
      const emitText = (text) => { emit({ role: "assistant", content: text }); emit({}, "stop"); };
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!isChild) {
        const nonTool = request.messages.filter((m) => m.role !== "tool");
        if (nonTool.some((m) => msgText(m).includes("Subagent progress update"))) state.heartbeatSeen = true;
        const resumeMsg = nonTool.find((m) => msgText(m).includes(RESUME_PREFIX));
        if (resumeMsg && !state.autoResume) {
          state.autoResume = { asUserMessage: resumeMsg.role === "user", carriesAMarker: msgText(resumeMsg).includes(delegateAMarker), text: msgText(resumeMsg).slice(0, 300) };
          state.taskWaitCallsBeforeAutoResume = state.taskWaitCalls;
        }
        if (parentStage === 0) {
          parentStage = 1;
          state.parentTaskArgsA = { agent: "explorer", task: "Summarize the project notes in one line." };
          emitToolCall("task-call-a", "Task", state.parentTaskArgsA);
        } else if (parentStage === 1) {
          // End the turn with plain text and no TaskWait: only the runtime's
          // automatic resume may wake the parent when A finishes.
          parentStage = 2;
          state.parentEndedTurnWithoutTaskWait = state.taskWaitCalls === 0 && !state.autoResume;
          emitText("PARENT_WAITING_FOR_A");
        } else if (parentStage === 2) {
          if (!state.autoResume) { state.errors.push("parent turn 2 arrived without the automatic resume message"); parentStage = 4; emitText("PARENT2_DONE_NO_AUTORESUME"); }
          else { parentStage = 3; state.parentTaskArgsB = { agent: "explorer", task: "Summarize the project notes in one line." }; emitToolCall("task-call-b", "Task", state.parentTaskArgsB); }
        } else if (parentStage === 3) {
          parentStage = 4;
          if (!toolNames.includes("TaskWait")) {
            if (toolNames.includes("ToolSearch") && !searchedTools.has("TaskWait")) {
              searchedTools.add("TaskWait");
              emitToolCall("taskwait-search-1", "ToolSearch", { query: "TaskWait" });
              parentStage = 3;
            } else { state.errors.push(`TaskWait not offered to parent; tools=${toolNames.join(",")}`); emitText("PARENT2_DONE_NO_TASKWAIT"); }
          } else {
            state.taskWaitCalls += 1;
            state.taskWaitArgs = state.delegationIds[1] ? { delegationIds: [state.delegationIds[1]] } : {};
            emitToolCall("taskwait-call-b", "TaskWait", state.taskWaitArgs);
          }
        } else {
          emitText((state.taskWaitResultText ?? "").includes(userMarker) ? "PARENT2_DONE" : "PARENT2_DONE_NO_MARKER");
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      // child
      if (childPhase === "A") {
        if ((request.messages ?? []).some((m) => m.role === "tool")) state.childAReadParentCalls += 1;
        state.childAFinalText = `DELEGATE_A_REPORT ${delegateAMarker}`;
        emitText(state.childAFinalText);
        childPhase = "B";
        res.end("data: [DONE]\n\n");
        return;
      }
      if (bStep === 0) {
        const all = JSON.stringify(request.messages);
        state.childBSawUserMarkerBeforeTool = all.includes(userMarker);
        state.childBSawAMarkerBeforeTool = all.includes(delegateAMarker);
      }
      if (bDone) {
        const found = state.bCalls.some((c) => c.payload?.messages?.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes(userMarker)));
        state.childBFinalText = found ? `CHILD_B_REPORT ${userMarker}` : "CHILD_B_REPORT_MARKER_NOT_FOUND";
        emitText(state.childBFinalText);
        res.end("data: [DONE]\n\n");
        return;
      }
      if (!toolNames.includes("ReadParentConversation")) {
        if (toolNames.includes("ToolSearch") && !searchedTools.has("ReadParentConversation")) {
          searchedTools.add("ReadParentConversation");
          emitToolCall("rpc-search-1", "ToolSearch", { query: "ReadParentConversation" });
        } else { state.errors.push(`ReadParentConversation not offered to child B; tools=${toolNames.join(",")}`); emitText("CHILD_B_TOOL_NOT_OFFERED"); }
        res.end("data: [DONE]\n\n");
        return;
      }
      const page1 = state.bCalls[2]?.payload;
      const page2 = state.bCalls[3]?.payload;
      const steps = [
        { query: userMarker.toLowerCase() },
        { limit: 51 },
        { offset: 0, limit: 1 },
        { offset: typeof page1?.nextOffset === "number" ? page1.nextOffset : 1, limit: 1 },
        { offset: typeof page2?.nextOffset === "number" ? page2.nextOffset : 2, limit: 1 },
      ];
      const args = steps[Math.min(bStep, steps.length - 1)];
      bStep += 1;
      if (bStep >= steps.length) bDone = true;
      emitToolCall(`rpc-b-${bStep}`, "ReadParentConversation", args);
      res.end("data: [DONE]\n\n");
    } catch (error) {
      state.errors.push(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  };
  return { handler, state };
}

// Oversized-message continuation variant (ADR 0351): the parent's current
// user message alone exceeds the 128 KiB UTF-8 payload budget, with the
// marker in its tail. The child must:
//  - call 1: {query: marker.toLowerCase()} -> one fragment page
//    (formatVersion 2, nextOffset null, truncated false, nextCursor set);
//  - calls 2..n: {query: <same>, cursor: <previous nextCursor>} (no offset)
//    until hasMore is false.
// The fixture reassembles fragments and only reports the marker when the
// joined text contains it contiguously with no truncation marker.
export function oversizedContinuationModelFixture({ marker, initialQuery, continuationQuery }) {
  assert.ok(marker, "fixture needs the parent user marker");
  const state = {
    errors: [], requests: [], parentToolNames: [], childToolNamesEver: [],
    parentTaskArgs: null, taskResultText: null, delegationId: null,
    taskWaitCalls: 0, taskWaitArgs: null, taskWaitResultText: null,
    readParentCalls: [], childFinalText: null,
    childSawMarkerBeforeTool: false,
    fragmentPages: [],
  };
  const pendingById = new Map();
  const harvestedIds = new Set();
  const searchedTools = new Set();
  let parentStage = 0;
  const toolText = (m) =>
    typeof m.content === "string" ? m.content : (m.content ?? []).map((i) => i.text ?? "").join("");
  const handler = async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "parent", object: "model" }, { id: "worker", object: "model" }] }));
        return;
      }
      let body = "";
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      const isChild = request.model === "worker";
      const toolNames = (request.tools ?? []).map((t) => t.function?.name).filter(Boolean);
      state.requests.push({ model: request.model, toolNames });
      if (!isChild && state.parentToolNames.length === 0) state.parentToolNames = toolNames;
      if (isChild) {
        for (const n of toolNames) if (!state.childToolNamesEver.includes(n)) state.childToolNamesEver.push(n);
      }
      for (const item of request.messages) {
        if (item.role !== "tool" || !item.tool_call_id) continue;
        const pend = pendingById.get(item.tool_call_id);
        if (!pend || harvestedIds.has(item.tool_call_id)) continue;
        harvestedIds.add(item.tool_call_id);
        pendingById.delete(item.tool_call_id);
        const text = toolText(item);
        if (pend.name === "Task") {
          state.taskResultText = text;
          const m = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
          if (m) state.delegationId = m[0];
        }
        if (pend.name === "TaskWait") state.taskWaitResultText = text;
        if (pend.name === "ReadParentConversation") {
          let payload = null;
          try { payload = JSON.parse(text); } catch { state.errors.push(`oversized ReadParentConversation result not JSON: ${text.slice(0, 200)}`); }
          state.readParentCalls.push({ args: pend.args, raw: text, payload });
          if (payload) state.fragmentPages.push(payload);
        }
      }
      const base = { id: `oversized-fixture-${state.requests.length}`, object: "chat.completion.chunk", created: 1, model: request.model };
      const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      const emitToolCall = (id, name, args) => { pendingById.set(id, { name, args }); emit({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }); emit({}, "tool_calls"); };
      const emitText = (text) => { emit({ role: "assistant", content: text }); emit({}, "stop"); };
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!isChild) {
        if (parentStage === 0) {
          parentStage = 1;
          state.parentTaskArgs = { agent: "explorer", task: "Summarize the project notes in one line." };
          emitToolCall("task-call-oversized", "Task", state.parentTaskArgs);
        } else if (parentStage === 1) {
          if (!toolNames.includes("TaskWait")) {
            if (toolNames.includes("ToolSearch") && !searchedTools.has("TaskWait")) {
              searchedTools.add("TaskWait");
              emitToolCall("taskwait-search-oversized", "ToolSearch", { query: "TaskWait" });
            } else { state.errors.push(`TaskWait not offered to parent; tools=${toolNames.join(",")}`); parentStage = 2; emitText("PARENT_DONE_NO_TASKWAIT"); }
          } else {
            parentStage = 2;
            state.taskWaitCalls += 1;
            state.taskWaitArgs = state.delegationId ? { delegationIds: [state.delegationId] } : {};
            emitToolCall("taskwait-call-oversized", "TaskWait", state.taskWaitArgs);
          }
        } else {
          emitText((state.taskWaitResultText ?? "").includes(marker) ? "PARENT_DONE" : "PARENT_DONE_NO_MARKER");
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      // child
      const calls = state.readParentCalls;
      if (calls.length === 0 && JSON.stringify(request.messages).includes(marker)) {
        state.childSawMarkerBeforeTool = true;
      }
      const last = calls[calls.length - 1]?.payload;
      if (last && last.hasMore === false) {
        // Reassemble: contiguous fragments, one role, no truncation marker.
        const messages = state.fragmentPages.flatMap((pg) => pg.messages ?? []);
        const joined = messages.map((m) => m.content).join("");
        const contiguous = messages.every((m, i) =>
          m.fragment && m.fragment.end - m.fragment.start === m.content.length
          && (i === 0 ? m.fragment.start === 0 : m.fragment.start === messages[i - 1].fragment.end));
        const found = contiguous && joined.includes(marker) && !joined.includes("[truncated]");
        state.childFinalText = found ? `CHILD_REPORT ${marker}` : "CHILD_REPORT_MARKER_NOT_FOUND";
        emitText(state.childFinalText);
        res.end("data: [DONE]\n\n");
        return;
      }
      if (!toolNames.includes("ReadParentConversation")) {
        if (toolNames.includes("ToolSearch") && !searchedTools.has("ReadParentConversation")) {
          searchedTools.add("ReadParentConversation");
          emitToolCall("rpc-search-oversized", "ToolSearch", { query: "ReadParentConversation" });
        } else { state.errors.push(`ReadParentConversation not offered to child; tools=${toolNames.join(",")}`); emitText("CHILD_TOOL_NOT_OFFERED"); }
        res.end("data: [DONE]\n\n");
        return;
      }
      const args = !last
        ? { query: initialQuery ?? marker.toLowerCase() }
        : { query: continuationQuery ?? initialQuery ?? marker.toLowerCase(), cursor: last.nextCursor };
      emitToolCall(`rpc-oversized-${calls.length + 1}`, "ReadParentConversation", args);
      res.end("data: [DONE]\n\n");
    } catch (error) {
      state.errors.push(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  };
  return { handler, state };
}

// Multi-keyword continuation variant: the parent's oversized user message
// carries two keywords (both in the one long message). The child first
// calls with a batch query in one order/case, then continues fragments
// with the same canonical set submitted reordered, recased, and with a
// duplicate entry — which must keep the cursor valid. The doubly-matching
// long message is reassembled from fragments exactly once.
export function multiKeywordContinuationModelFixture({ marker, queries, followupQueries }) {
  assert.ok(marker, "fixture needs the parent user marker");
  assert.ok(Array.isArray(queries) && queries.length > 0, "fixture needs a keyword batch");
  return oversizedContinuationModelFixture({
    marker,
    initialQuery: queries,
    continuationQuery: followupQueries ?? queries,
  });
}
