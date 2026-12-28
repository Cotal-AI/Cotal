import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";

const usage = { input_tokens: 5, output_tokens: 5 };

function anthropic(model, instruction) {
  const content = instruction.tool
    ? { type: "tool_use", id: `toolu_${randomUUID().replaceAll("-", "")}`, name: instruction.tool, input: instruction.args }
    : { type: "text", text: instruction.text };
  const id = `msg_${randomUUID()}`, stop_reason = instruction.tool ? "tool_use" : "end_turn";
  const answer = { id, type: "message", role: "assistant", model, content: [content], stop_reason, stop_sequence: null, usage };
  const start = instruction.tool ? { ...content, input: {} } : { type: "text", text: "" };
  const delta = instruction.tool ? { type: "input_json_delta", partial_json: JSON.stringify(instruction.args) } : { type: "text_delta", text: instruction.text };
  return { answer, events: [
    { type: "message_start", message: { ...answer, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: start },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage },
    { type: "message_stop" },
  ] };
}

function responses(instruction) {
  const id = `resp_${randomUUID()}`;
  const item = instruction.tool
    ? { type: "function_call", id: `fc_${randomUUID()}`, call_id: `call_${randomUUID()}`, name: instruction.tool, ...(instruction.namespace ? { namespace: instruction.namespace } : {}), arguments: JSON.stringify(instruction.args), status: "completed" }
    : { type: "message", id: `msg_${randomUUID()}`, role: "assistant", content: [{ type: "output_text", text: instruction.text, annotations: [] }] };
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, usage: { ...usage, input_tokens_details: null, output_tokens_details: null, total_tokens: 10 } } },
  ];
}

const json = (res, code, body) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));

function chat(res, body, instruction) {
  const base = { id: `chatcmpl_${randomUUID()}`, model: body.model, created: 1 };
  const tool = instruction.tool && { id: `call_${randomUUID()}`, type: "function", function: { name: instruction.tool, arguments: JSON.stringify(instruction.args) } };
  const finish_reason = tool ? "tool_calls" : "stop", message = { role: "assistant", content: tool ? null : instruction.text, ...(tool ? { tool_calls: [tool] } : {}) };
  const tokens = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
  if (!body.stream) return json(res, 200, { ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage: tokens });
  const frame = (delta, ending) => `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: ending }] })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(frame({ role: "assistant" }, null) + frame(tool ? { tool_calls: [{ index: 0, ...tool }] } : { content: instruction.text }, null) + frame({}, finish_reason) + "data: [DONE]\n\n");
}

export async function modelServer(protocol, markers, { app, model }) {
  const seen = [];
  let requests = 0;
  let sender;
  let searched = false;
  let listed = false;
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 4_000_000) req.destroy();
    });
    req.on("end", async () => {
      const path = req.url?.split("?")[0];
      if (path === "/v1/messages/count_tokens") return json(res, 200, { input_tokens: 5 });
      if (path === "/v1/models") return json(res, 200, { object: "list", data: [{ id: model, object: "model", owned_by: "local" }] });
      const expected = { anthropic: "/v1/messages", responses: "/v1/responses", chat: "/v1/chat/completions" };
      if (path !== expected[protocol]) return json(res, 404, {});
      let body;
      try { body = JSON.parse(raw); } catch { return json(res, 400, {}); }
      requests++;
      const input = protocol === "responses" ? body.input : body.messages;
      const last = Array.isArray(input) ? input.filter(item => item.role === "user").at(-1) : input;
      // Replayed history on a tool continuation is not another delivery of the DM.
      const afterUser = Array.isArray(input) && last ? input.slice(input.lastIndexOf(last) + 1) : [];
      const toolResult = item => item.role === "tool" || item.type === "function_call_output" || item.content?.some?.(part => part.type === "tool_result");
      const continuation = (Array.isArray(input) && input.at(-1) && toolResult(input.at(-1))) || app === "hermes" && afterUser.some(toolResult);
      const hasMarker = JSON.stringify(last ?? "").includes(markers.dm);
      const offered = Array.isArray(body.tools) ? body.tools : [];
      // Hermes also asks for a title or summary without tools, using the same message history.
      const dm = !continuation && hasMarker && (app !== "hermes" || offered.length > 0);
      if (app === "hermes" && hasMarker) {
        const users = input.filter(item => item.role === "user").length;
        const roles = afterUser.map(item => ["assistant", "tool", "system", "developer", "user"].includes(item.role) ? item.role : "other");
        console.log(`info Hermes DM request at=${new Date().toISOString()} userMessages=${users} afterUser=${roles.join(",") || "none"} toolContinuation=${continuation ? "yes" : "no"} stream=${body.stream ? "yes" : "no"} tools=${body.tools?.length ?? 0}`);
      }
      if (app === "codex" && dm && !listed) {
        listed = true;
        const label = value => typeof value === "string" && /^[a-z0-9_.-]{1,120}$/i.test(value) ? value : "?";
        const describe = ({ type, name, tools, function: fn }) => `${label(type)}:${label(name ?? fn?.name)}${Array.isArray(tools) ? `(${tools.map(inner => label(inner.name ?? inner.function?.name)).join(",")})` : ""}`;
        console.log(`info Codex tool names: ${offered.map(describe).join(" ") || "none"}`);
      }
      const tools = offered.flatMap(item => item.type === "namespace" && Array.isArray(item.tools)
        ? item.tools.map(inner => ({ name: inner.name ?? inner.function?.name, namespace: item.name }))
        : [{ name: item.name ?? item.function?.name }]);
      const tool = tools.find(({ name }) => typeof name === "string" && /(?:^|[_\.])cotal_dm$/.test(name));
      const wrapper = app === "jcode" && tools.find(({ name }) => name === "mcp" || name === "mcp_call");
      const deferred = (name, args) => ({ tool: wrapper.name, args: { ...(wrapper.name === "mcp" ? { action: "call" } : {}), server: "cotal", tool: name, arguments: args } });
      let instruction = { text: "The local model answered." };
      const readiness = app === "jcode" && JSON.stringify(last ?? "").includes("Call the cotal_orientation tool exactly once now");
      if (tools.length || dm || readiness) seen.push({ persona: raw.includes(markers.persona), dm, tool: Boolean(tool || wrapper) });
      if (readiness && !afterUser.some(toolResult)) {
        const direct = tools.find(({ name }) => typeof name === "string" && /(?:^|__)cotal_orientation$/.test(name));
        if (direct) instruction = { tool: direct.name, args: {} };
        else if (wrapper) instruction = deferred("cotal_orientation", {});
      } else if (app === "hermes" && dm) {
        // Hermes returns its final text to the DM sender through the gateway adapter.
        instruction = { text: markers.reply };
      } else if ((dm || searched && raw.includes(markers.dm)) && tool && sender) {
        instruction = { tool: tool.name, namespace: tool.namespace, args: { to: sender, text: markers.reply } };
        searched = false;
      } else if (dm && wrapper && sender) {
        instruction = deferred("cotal_dm", { to: sender, text: markers.reply });
      } else if (dm && !tool && tools.some(({ name }) => name === "ToolSearch")) {
        instruction = { tool: "ToolSearch", args: { query: "select:mcp__cotal__cotal_dm", max_results: 3 } };
        searched = true;
      }
      if (protocol === "chat") return chat(res, body, instruction);
      const slow = tools.length ? Number(process.env.TRIAL_SLOW_MS ?? 0) : 0;
      if (slow) console.log(`info the model waits ${slow} ms before its answer begins (${dm ? "the message" : "another request"})`);
      await pause(slow);
      if (res.destroyed) return console.log("info the request was given up before the answer began");
      const response = protocol === "anthropic" ? anthropic(body.model, instruction) : undefined;
      if (response && !body.stream) return json(res, 200, response.answer);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of response?.events ?? responses(instruction)) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  server.requestTimeout = 30_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { address: `http://127.0.0.1:${server.address().port}`, seen, requests: () => requests, sender: value => { sender = value; }, close: () => { server.close(); server.closeAllConnections(); } };
}
