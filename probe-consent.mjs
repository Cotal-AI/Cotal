// What Claude Code itself records about a folder, and what a start with the person's own settings only leaves out. The model server is a stand-in.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
const windows = process.platform === "win32";
const root = realpathSync.native(mkdtempSync(join(windows ? process.env.RUNNER_TEMP : tmpdir(), "consent-")));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (test, ms) => { const end = Date.now() + ms; for (;;) { const hit = await test(); if (hit) return hit; if (Date.now() > end) return undefined; await wait(200); } };
const requests = [];
const text = (t) => [["message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }], ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }], ["content_block_delta", { index: 0, delta: { type: "text_delta", text: t } }], ["content_block_stop", { index: 0 }], ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }], ["message_stop", {}]];
const server = createServer((req, res) => { let body = ""; req.on("data", (c) => body += c); req.on("end", () => {
  if (!req.url.startsWith("/v1/messages")) { res.writeHead(404, { "content-type": "application/json" }); return res.end("{}"); }
  if (req.url.includes("count_tokens")) { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"input_tokens":5}'); }
  let json = {}; try { json = JSON.parse(body); } catch {} if (json.tools?.length) requests.push(body);
  if (json.stream) { res.writeHead(200, { "content-type": "text/event-stream" }); for (const [type, rest] of text("ok")) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`); return res.end(); }
  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
}); });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
let count = 0;
/** A person's own profile: Claude has been opened before, and this folder never. */
function person(settings = {}) {
  const home = join(root, `home${++count}`); mkdirSync(join(home, ".claude"), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:COTAL_|CLAUDE|ANTHROPIC_|CI$|GITHUB_|ACTIONS_)/i.test(k)));
  Object.assign(env, { HOME: home, USERPROFILE: home, ANTHROPIC_AUTH_TOKEN: "stand-in", ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" })); writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(settings));
  return { home, env, config: () => JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")), settings: () => JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")) };
}
const folder = (name) => { const d = join(root, `${name}${++count}`); mkdirSync(d); return d; };
const recorded = (who, dir) => { const p = who.config().projects ?? {}; const own = Object.entries(p).find(([k]) => k.replaceAll("\\", "/").toLowerCase() === dir.replaceAll("\\", "/").toLowerCase()); return own ? `hasTrustDialogAccepted=${JSON.stringify(own[1].hasTrustDialogAccepted)} keys=${Object.keys(own[1]).sort().join(",")}` : `no entry (${Object.keys(p).length} entries)`; };
const claude = windows ? join(process.env.CLAUDE_BIN ?? "") : "claude";
/** One start the way Cotal does it: stream-json in and out, one turn. */
async function start(who, cwd, more, mark) {
  const child = spawn(claude, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio", ...more], { cwd, env: who.env, windowsHide: true });
  let out = "", err = ""; child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d); child.on("error", (e) => err += e);
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "a", request: { subtype: "initialize" } })}\n`);
  const reply = await until(() => out.split("\n").map((l) => { try { return JSON.parse(l); } catch {} }).find((f) => f?.type === "control_response"), 60_000);
  child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: mark }, parent_tool_use_id: null, session_id: "" })}\n`);
  const turn = await until(() => requests.find((r) => r.includes(mark)), 40_000); await wait(2500);
  const init = out.split("\n").map((l) => { try { return JSON.parse(l); } catch {} }).find((f) => f?.type === "system" && f.subtype === "init");
  child.stdin.end(); await Promise.race([new Promise((r) => child.once("close", r)), wait(8000).then(() => child.kill("SIGKILL"))]); await wait(500);
  return { mode: reply?.response?.response?.current_permission_mode, initMode: init?.permissionMode, turn, init, exit: child.exitCode, err: err.trim().slice(-600) };
}
const say = (what, value) => console.log(`${what}: ${value}`);
console.log(`claude ${spawnSync(claude, ["--version"], { encoding: "utf8" }).stdout?.trim()} on ${process.platform}`);

{ // Whether Claude itself ever writes false: entries it makes for another reason, in a folder nobody was asked about.
  const cli = (who, cwd, args) => { const r = spawnSync(claude, args, { cwd, env: who.env, encoding: "utf8", timeout: 60_000, windowsHide: true }); return `exit ${r.status}`; };
  const a = person(), d = folder("mcpadd"); say("5a claude mcp add (this folder only)", `${cli(a, d, ["mcp", "add", "probe", "--", process.execPath, "-e", "0"])} | ${recorded(a, d)}`);
  const r = await start(a, d, ["--permission-mode", "auto", "--setting-sources", "user"], "AFTER-ADD-MARK"); say("5b a start without a terminal after that", `${recorded(a, d)} | turn ${!!r.turn} | servers ${(r.init?.mcp_servers ?? []).map((m) => `${m.name}:${m.status}`).join(" ") || "none"}`);
  const b = person(), e = folder("mcplist"); say("5c claude mcp list", `${cli(b, e, ["mcp", "list"])} | ${recorded(b, e)}`);
  const c = person(), f = folder("reset"); say("5d claude mcp reset-project-choices", `${cli(c, f, ["mcp", "reset-project-choices"])} | ${recorded(c, f)}`);
}
server.close(); console.log("END"); process.exit(0);
