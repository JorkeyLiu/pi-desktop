import assert from "node:assert/strict";

// Deterministic loopback SSE model for nested-delegation production-path E2E.
// Only the model service is scripted; DesktopAgentRuntime, the Task tool
// family, and host tool execution are the real built code. The scenario
// callback receives every recorded request (model id, serialized messages,
// tool names, harvested tool results by call id) and returns the next
// assistant turn: { calls: [{id,name,args}], text }, { hold: Promise, ... }
// to keep a request in flight until the scenario releases it, or
// { httpStatus, httpError? } to answer with a scripted HTTP failure.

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
            // A response may carry progress text beside its tool calls;
            // scenarios that pass only calls or only text keep the exact
            // legacy delta shape.
            ...(text ? { content: text } : {}),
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

  function replyResponses(res, model, calls, text) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const id = `resp-nested-${++state.sequence}`;
    const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    const base = { id, object: "response", model, status: "in_progress" };
    send({ type: "response.created", response: base });
    const output = [];
    let nextOutputIndex = 0;
    if (calls?.length && text) {
      // Progress text beside the calls, as its own message item first.
      const item = { type: "message", id: `msg_${id}`, role: "assistant", content: [{ type: "output_text", text, annotations: [] }], status: "completed" };
      output.push(item);
      send({ type: "response.output_item.added", output_index: nextOutputIndex, item: { ...item, content: [], status: "in_progress" } });
      send({ type: "response.content_part.added", item_id: item.id, output_index: nextOutputIndex, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      send({ type: "response.output_text.delta", item_id: item.id, output_index: nextOutputIndex, content_index: 0, delta: text });
      send({ type: "response.output_text.done", item_id: item.id, output_index: nextOutputIndex, content_index: 0, text });
      send({ type: "response.content_part.done", item_id: item.id, output_index: nextOutputIndex, content_index: 0, text: item.content[0] });
      send({ type: "response.output_item.done", output_index: nextOutputIndex, item });
      nextOutputIndex += 1;
    }
    if (calls?.length) {
      calls.forEach((call, index) => {
        const item = { type: "function_call", id: `fc_${call.id}`, call_id: call.id, name: call.name, arguments: JSON.stringify(call.args ?? {}), status: "completed" };
        output.push(item);
        send({ type: "response.output_item.added", output_index: nextOutputIndex + index, item: { ...item, arguments: "", status: "in_progress" } });
        send({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: nextOutputIndex + index, delta: item.arguments });
        send({ type: "response.function_call_arguments.done", item_id: item.id, output_index: nextOutputIndex + index, arguments: item.arguments, name: call.name });
        send({ type: "response.output_item.done", output_index: nextOutputIndex + index, item });
      });
    } else {
      const body = text ?? "Finished";
      const item = { type: "message", id: `msg_${id}`, role: "assistant", content: [{ type: "output_text", text: body, annotations: [] }], status: "completed" };
      output.push(item);
      send({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } });
      send({ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      send({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: body });
      send({ type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: body });
      send({ type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] });
      send({ type: "response.output_item.done", output_index: 0, item });
    }
    send({ type: "response.completed", response: { ...base, status: "completed", output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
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
        // Wire-level body + url: scenarios asserting request-shaping
        // contracts (e.g. root maxTokens -> max_output_tokens) read the
        // exact JSON the runtime sent, not a reconstruction from messages.
        body: request,
        url: req.url ?? "",
        // Request-shaping evidence for isolated-summary scenarios: the
        // system/developer text (how a summary request is identified on
        // the wire), the forced tool choice if any, and the headers.
        systemText: (request.messages ?? [])
          .filter((m) => m.role === "system" || m.role === "developer")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
          .join("\n"),
        toolChoice: request.tool_choice ?? null,
        headers: req.headers ?? {},
      };
      state.requests.push(record);
      const action = await respond(record, state);
      if (action?.hold) await action.hold;
      for (const call of action?.calls ?? []) {
        pendingById.set(call.id, call.name);
        state.callsById.set(call.id, call.name);
      }
      // A scripted HTTP failure (summary-retry scenarios): answer with the
      // status instead of a completion so the runtime's retry policy sees
      // the same wire a flaky provider would send.
      if (action?.httpStatus) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(action.httpStatus, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: action.httpError ?? `fixture HTTP ${action.httpStatus}`, type: "fixture_error" } }));
        }
        return;
      }
      if (res.writableEnded || res.destroyed) return;
      // OpenAI Responses wire shape (apiStyle "responses"): the adapter
      // posts to /responses and parses response.* SSE events. Scenarios
      // pinned to that adapter (root maxTokens wire evidence) need the
      // fixture to answer in kind; chat-shaped requests keep the legacy
      // chat.completion.chunk reply above.
      if ((req.url ?? "").includes("/responses")) {
        replyResponses(res, request.model, action?.calls, action?.text);
        return;
      }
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
