import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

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
    ? { type: "function_call", id: `fc_${randomUUID()}`, call_id: `call_${randomUUID()}`, name: instruction.tool, arguments: JSON.stringify(instruction.args), status: "completed" }
    : { type: "message", id: `msg_${randomUUID()}`, role: "assistant", content: [{ type: "output_text", text: instruction.text, annotations: [] }] };
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, usage: { ...usage, input_tokens_details: null, output_tokens_details: null, total_tokens: 10 } } },
  ];
}

const json = (res, code, body) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));

export async function modelServer(protocol, markers) {
  const seen = [];
  let sender;
  let searched = false;
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 4_000_000) req.destroy();
    });
    req.on("end", () => {
      const path = req.url?.split("?")[0];
      if (path === "/v1/messages/count_tokens") return json(res, 200, { input_tokens: 5 });
      if (path === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "trial", object: "model", owned_by: "local" }] });
      if (path !== (protocol === "anthropic" ? "/v1/messages" : "/v1/responses")) return json(res, 404, {});
      let body;
      try { body = JSON.parse(raw); } catch { return json(res, 400, {}); }
      const input = protocol === "anthropic" ? body.messages : body.input;
      const last = Array.isArray(input) ? input.filter(item => item.role === "user").at(-1) : input;
      // Replayed history on a tool continuation is not another delivery of the DM.
      const continuation = Array.isArray(input) && (input.at(-1)?.type === "function_call_output" || input.at(-1)?.content?.some?.(item => item.type === "tool_result"));
      const dm = !continuation && JSON.stringify(last ?? "").includes(markers.dm);
      const tools = (body.tools ?? []).map(tool => tool.name ?? tool.function?.name).filter(name => typeof name === "string");
      const tool = tools.find(name => /(?:^|[_\.])cotal_dm$/.test(name));
      if (tools.length || dm) seen.push({ persona: raw.includes(markers.persona), dm, tool: Boolean(tool) });
      let instruction = { text: "The local model answered." };
      if ((dm || searched && raw.includes(markers.dm)) && tool && sender) {
        instruction = { tool, args: { to: sender, text: markers.reply } };
        searched = false;
      } else if (dm && !tool && tools.includes("ToolSearch")) {
        instruction = { tool: "ToolSearch", args: { query: "select:mcp__cotal__cotal_dm", max_results: 3 } };
        searched = true;
      }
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
  return { address: `http://127.0.0.1:${server.address().port}`, seen, sender: value => { sender = value; }, close: () => { server.close(); server.closeAllConnections(); } };
}
