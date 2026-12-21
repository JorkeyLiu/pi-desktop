import assert from "node:assert/strict";

// Deterministic loopback SSE model for nested-delegation production-path E2E.
// Only the model service is scripted; DesktopAgentRuntime, the Task tool
// family, and host tool execution are the real built code. The scenario
// callback receives every recorded request (model id, serialized messages,
// tool names, harvested tool results by call id) and returns the next
// assistant turn: { calls: [{id,name,args}], text } or { hold: Promise, ... }
// to keep a request in flight until the scenario releases it.

export function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  return JSON.stringify(message?.content ?? "");
}

export function createNestedDelegationModel(respond) {
  assert.equal(typeof respond, "function", "model fixture needs a respond callback");
  const state = {
    errors: [],
    sequence: 0,
    requests: [], // {model, toolNames, messages, raw, toolResults: Map<id,{name,text}>}
    callsById: new Map(),
  };
  const pendingById = new Map();
  // Dedupe harvested results by (call id, result text), not call id alone:
  // scenarios may reuse a call id for a later, distinct call in another
  // agent loop, and a permanent id-only block would drop that delivery.
  const harvestedKeys = new Set();

  function reply(res, model, calls, text) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, finish_reason) => res.write(`data: ${JSON.stringify({
      id: `nested-fixture-${++state.sequence}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    chunk(
      calls?.length
        ? {
            role: "assistant",
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
            })),
          }
        : { role: "assistant", content: text ?? "Finished" },
      null,
    );
    chunk({}, calls?.length ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  }

  const handler = async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          data: ["parent", "nexus", "worker"].map((id) => ({ id, object: "model" })),
        }));
        return;
      }
      let raw = "";
      for await (const part of req) raw += part;
      const request = JSON.parse(raw);
      const toolNames = (request.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
      const toolResults = new Map();
      for (const item of request.messages ?? []) {
        if (item.role !== "tool" || !item.tool_call_id) continue;
        const name = pendingById.get(item.tool_call_id) ?? state.callsById.get(item.tool_call_id);
        if (!name) continue;
        const text = typeof item.content === "string"
          ? item.content
          : (item.content ?? []).map((c) => c.text ?? "").join("");
        const harvestKey = `${item.tool_call_id}\n${text}`;
        if (harvestedKeys.has(harvestKey)) continue;
        harvestedKeys.add(harvestKey);
        toolResults.set(item.tool_call_id, { name, text });
      }
      const record = {
        model: request.model,
        toolNames,
        messages: request.messages ?? [],
        raw: JSON.stringify(request.messages ?? []),
        toolResults,
        index: state.requests.length,
      };
      state.requests.push(record);
      const action = await respond(record, state);
      if (action?.hold) await action.hold;
      for (const call of action?.calls ?? []) {
        pendingById.set(call.id, call.name);
        state.callsById.set(call.id, call.name);
      }
      if (res.writableEnded) return;
      reply(res, request.model, action?.calls, action?.text);
    } catch (error) {
      state.errors.push(error);
      if (!res.headersSent) res.writeHead(500);
      if (!res.writableEnded) res.end(String(error));
    }
  };

  return { handler, state };
}

export function toolResultText(record, name) {
  return [...record.toolResults.values()]
    .filter((entry) => entry.name === name)
    .map((entry) => entry.text)
    .join("\n");
}

export function latestToolResultText(record, name) {
  const entries = [...record.toolResults.entries()]
    .filter(([, entry]) => entry.name === name);
  return entries.at(-1)?.[1]?.text ?? "";
}
