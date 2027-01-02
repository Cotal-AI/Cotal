// Stand-in model. LONG_<n> holds the turn with a command of n seconds, CHILD starts another agent, everything else gets one word.
import { createServer } from "node:http"; import { appendFileSync } from "node:fs"; import { randomUUID } from "node:crypto";
const [port, log] = [Number(process.argv[2]), process.argv[3]];
const id = (p) => p + randomUUID().replaceAll("-", "").slice(0, 24);
createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
  if (!req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end("{}");
  if (req.url.includes("count_tokens")) return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
  const q = JSON.parse(raw || "{}"), rows = q.messages ?? [], tools = q.tools ?? [], at = rows.findLastIndex((m) => m.role === "assistant"), last = JSON.stringify(rows.slice(at + 1)), whole = JSON.stringify(rows);
  const main = tools.length > 3, before = at >= 0 ? JSON.stringify(rows[at]) : "", answered = last.includes("tool_result");
  const spawn = tools.find((t) => /cotal_spawn$/.test(t.name))?.name;
  let call = null;
  if (main && /LONG_\d+/.test(last) && !answered) call = ["Bash", { command: `sleep ${last.match(/LONG_(\d+)/)[1]}`, description: "Work" }];
  else if (main && last.includes("handed you its turn") && !answered) call = ["Bash", { command: "sleep 50", description: "Step" }];
  else if (main && last.includes("RUN_UPDATE") && !answered) call = ["Bash", { command: `cotal update --space ${process.env.S_NAME} > inside.txt 2>&1`, description: "Update" }];
  else if (main && last.includes("CHILD_NOW") && !answered) call = spawn ? [spawn, { name: "child", prompt: "PERSONA_child say one word", persona: { prompt: "PERSONA_child Answer each message with one word." } }] : ["ToolSearch", { query: "select:mcp__cotal__cotal_spawn" }];
  else if (main && answered && before.includes("select:mcp__cotal__cotal_spawn") && spawn) call = [spawn, { name: "child", prompt: "PERSONA_child say one word", persona: { prompt: "PERSONA_child Answer each message with one word." } }];
  const ask = main ? (answered ? whole : last).match(/.*CALL:(cotal_\w+):([A-Za-z0-9+\/=]+):/)?.slice(1) : undefined, asked = ask && tools.find((t) => t.name.endsWith(ask[0]))?.name;
  if (ask && (!answered || before.includes(`select:mcp__cotal__${ask[0]}`))) call = asked ? [asked, JSON.parse(Buffer.from(ask[1], "base64").toString("utf8"))] : answered ? null : ["ToolSearch", { query: `select:mcp__cotal__${ask[0]}` }];
  // CHAIN:<base64 of [[tool, args], ...]>: runs the steps one after another in one turn. Every answer goes into the log.
  const from = rows.findLastIndex((m) => m.role !== "assistant" && JSON.stringify(m.content).includes("CHAIN:") && !JSON.stringify(m.content).includes("tool_result"));
  const later = from >= 0 ? rows.slice(from + 1) : [], steps = from >= 0 ? JSON.parse(Buffer.from(JSON.stringify(rows[from].content).match(/.*CHAIN:([A-Za-z0-9+\/=]+):/)[1], "base64").toString("utf8")) : [];
  const uses = later.filter((m) => m.role === "assistant").flatMap((m) => Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_use") : []), done = uses.filter((u) => u.name !== "ToolSearch").length;
  if (main && from >= 0 && (answered || at < from) && done < steps.length) { const [n, a] = steps[done], t = tools.find((x) => x.name === n || x.name.endsWith("__" + n))?.name; call = t ? [t, a] : ["ToolSearch", { query: `select:mcp__cotal__${n}` }]; }
  const said = rows.slice(at + 1).flatMap((m) => Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []).map((c) => typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join(" ")).join(" ");
  if (main && answered && from >= 0 && uses.at(-1)?.name !== "ToolSearch") console.log(new Date().toISOString().slice(11, 19), uses.at(-1)?.name.replace(/^.*__/, ""), JSON.stringify(said.slice(0, 1500)));
  const wish = main && !answered ? last.match(/HISTORY_NOW|SEARCH_NOW/)?.[0] : undefined, tool = (n) => tools.find((t) => t.name.endsWith(n))?.name;
  const want = { HISTORY_NOW: ["cotal_history", { channel: "lab" }], SEARCH_NOW: ["cotal_endpoints", { query: "manager" }] };
  if (wish) call = tool(want[wish][0]) ? [tool(want[wish][0]), want[wish][1]] : ["ToolSearch", { query: `select:mcp__cotal__${want[wish][0]}` }];
  else if (main && answered && !call) for (const [n, a] of Object.values(want)) if (before.includes(`select:mcp__cotal__${n}`) && tool(n)) call = [tool(n), a];
  const agent = JSON.stringify(q.system ?? "").match(/PERSONA_([a-z]+)/)?.[1] ?? whole.match(/PERSONA_([a-z]+)/)?.[1];
  if (main) appendFileSync(log, JSON.stringify({ t: new Date().toISOString().slice(11, 19), agent, sys: /PERSONA_[a-z]+/.test(JSON.stringify(q.system ?? "")), inrows: /PERSONA_[a-z]+/.test(whole), order: (JSON.stringify(q.system ?? "").match(/ROLE_[a-z]+|LIMIT_[a-z]+|Your owner changed|Your owner took away|PERSONA_[a-z]+/g) ?? []).filter((v, i, l) => v !== l[i - 1]).join(" > "), extra: /EDITED_LINE/.test(JSON.stringify(q.system ?? "") + whole), role: JSON.stringify(q.system ?? "").match(/(?:ROLE|LIMIT)_[a-z]+/g) ?? [], roleRows: whole.match(/(?:ROLE|LIMIT)_[a-z]+/g) ?? [], rows: rows.length, fresh: [...new Set(last.match(/NOTE_\w+?_/g) ?? [])], all: whole.match(/NOTE_\w+?_/g) ?? [], call: call?.[0], answer: answered ? last.slice(0, 900) : undefined }) + "\n");
  const base = { id: id("msg_"), type: "message", role: "assistant", model: q.model ?? "stand-in", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
  if (!q.stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...base, content: [{ type: "text", text: "noted" }], stop_reason: "end_turn" }));
  res.writeHead(200, { "content-type": "text/event-stream" }); const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", { message: base });
  if (call) { send("content_block_start", { index: 0, content_block: { type: "tool_use", id: id("toolu_"), name: call[0], input: {} } }); send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call[1]) } }); }
  else { send("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "noted" } }); }
  send("content_block_stop", { index: 0 }); send("message_delta", { delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }); send("message_stop", {}); res.end();
}); }).listen(port, "127.0.0.1");
