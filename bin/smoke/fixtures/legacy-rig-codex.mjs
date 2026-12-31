// The `codex` the legacy carry-over rig puts first on PATH: the existing fake `codex app-server` plus ONE tool call the fake cannot
// make. The connector under test is the shipped Codex connector; it starts this file by name and hands it its own arguments and
// its own environment, so everything read here is this process's own.
//
// What it adds to the fake, and nothing else: when the rig creates the file named `ask` beside this one, it calls the connector's
// loopback tool endpoint ONCE per tool listed in that file (`cotal_connection_status`, `cotal_orientation`) with the bearer token it
// was given, writes the JSON of each answer to `answers.json` beside this one, and removes `ask`. It starts no turn, sends no
// message and makes no other call. The token is never written to a file or printed.
//
// The shim the rig writes as `codex` passes the rig's own folder as the first argument, baked into the shim file, because the
// connector's launch forwards no variable of the rig's. That folder holds `fake` (the path of the fake) and `log` (the path of
// its journal), written by the rig before it starts anything.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = process.argv[2];
if (!here) process.exit(2);
const fake = readFileSync(join(here, "fake"), "utf8").trim();
const log = readFileSync(join(here, "log"), "utf8").trim();
const argv = process.argv.slice(3);
// This process's own pid, so the rig can count it at teardown. Nothing else about this process is written.
writeFileSync(join(here, `wrapper-${process.pid}`), "");
const child = spawn(process.execPath, [fake, ...argv], { env: { ...process.env, FAKE_CODEX_LOG: log, FAKE_CODEX_END_MARK: join(here, "end") }, stdio: "inherit" });
child.once("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
child.once("error", () => process.exit(2));

const urlArg = argv.findIndex((word, index) => word === "-c" && argv[index + 1]?.startsWith("mcp_servers.cotal.url="));
const url = urlArg < 0 ? undefined : argv[urlArg + 1].slice("mcp_servers.cotal.url=".length).replace(/^"|"$/g, "");
const token = process.env.COTAL_MCP_TOKEN;
const parse = (text) => {
  const data = text.split("\n").filter((line) => line.startsWith("data:"));
  try { return JSON.parse(data.length ? data[data.length - 1].slice(5).trim() : text); } catch { return undefined; }
};

async function call(tool, thread) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const init = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy-rig", version: "0.0.0" } } }) });
  if (!init.ok) return { tool, http: init.status };
  const session = init.headers.get("mcp-session-id");
  await init.text();
  const withSession = { ...headers, ...(session ? { "mcp-session-id": session } : {}) };
  await fetch(url, { method: "POST", headers: withSession, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const response = await fetch(url, { method: "POST", headers: withSession, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: {}, _meta: { threadId: thread } } }) });
  const body = parse(await response.text());
  const text = body?.result?.content?.find?.((part) => part.type === "text")?.text;
  return { tool, http: response.status, text: typeof text === "string" ? text : undefined };
}

// The thread the fake runs is the one it journals as `rollout.thread`, or `t_fake` when it writes none.
const threadOf = () => {
  try {
    const rows = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return rows.find((row) => row.ev === "rollout")?.thread ?? "t_fake";
  } catch { return "t_fake"; }
};

const ask = join(here, "ask");
if (url) {
  let busy = false;
  setInterval(async () => {
    if (busy || !existsSync(ask)) return;
    busy = true;
    try {
      const tools = readFileSync(ask, "utf8").split("\n").map((line) => line.trim()).filter((line) => /^cotal_[a-z_]+$/.test(line));
      rmSync(ask, { force: true });
      const answers = [];
      for (const tool of tools) answers.push(await call(tool, threadOf()).catch(() => ({ tool, http: 0 })));
      writeFileSync(join(here, "answers.json"), JSON.stringify(answers));
    } finally { busy = false; }
  }, 50).unref();
}
