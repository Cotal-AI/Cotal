// An open Claude Code chat (its server, reader and background hold) across real Windows app updates, from installers built off one commit.
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const [released, first, next] = process.argv.slice(2);
const root = join(process.env.LOCALAPPDATA, "Cotal"), node = join(root, "node.exe"), cli = join(root, "runtime", "dist", "cotal.js"), setupHome = join(process.env.LOCALAPPDATA, "CotalSetup");
const bad = [];
const say = (name, value) => console.log(`PROBE ${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const check = (name, ok, detail) => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`); if (!ok) bad.push(name); };
const json = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch (error) { return { unreadable: error.code ?? error.message }; } };
const hash = path => { try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch (error) { return error.code; } };
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH", "PSModulePath"].includes(key)));
Object.assign(env, { COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1" });
const run = (file, args, timeout) => new Promise(resolve => execFile(file, args, { env, windowsHide: true, timeout, maxBuffer: 1 << 24 }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? null : 0, stdout, stderr })));
const installer = version => join(process.env.RUNNER_TEMP, "installers", `Cotal_${version}_x64-setup.exe`);
const installed = () => json(join(root, "runtime", "package.json")).version;
async function setup(name, version, args = ["/S"]) {
  rmSync(join(setupHome, "result.json"), { force: true });
  const started = Date.now(), { code } = await run(installer(version), args, 420_000), result = json(join(setupHome, "result.json"));
  const row = { exit: code, seconds: Math.round((Date.now() - started) / 1000), installed: installed(), outcome: result.outcome, code: result.code, message: result.message };
  say(name, row); return row;
}
async function bridge(request, timeout = 600_000) {
  const child = spawn(node, [`\\\\?\\${cli}`, "daemon", "desktop"], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.setEncoding("utf8").on("data", text => { out += text; }); child.stderr.setEncoding("utf8").on("data", text => { err += text; });
  const timer = setTimeout(() => child.kill(), timeout);
  child.stdin.end(`${JSON.stringify(request)}\n`);
  await new Promise(resolve => child.on("close", resolve)); clearTimeout(timer);
  const frames = out.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return { raw: line }; } });
  return frames.find(frame => frame.event === "result") ?? { none: true, out: out.slice(-1500), err: err.slice(-1500) };
}
async function serviceAt(version) {
  for (const end = Date.now() + 180_000; Date.now() < end; await delay(1000)) {
    const { code, stdout } = await run(node, [cli, "daemon", "status", "--json"], 60_000);
    try { if (code === 0 && JSON.parse(stdout).result?.version === version) return true; } catch { /* still starting */ }
  }
  return false;
}
const plugin = join(root, "claude-plugin", "cotal"), codexPlugin = join(root, "codex-plugin", "plugins", "cotal");
const record = () => json(join(plugin, "dist", "cli.json"));
const codexCache = join(homedir(), ".codex", "plugins", "cache", "cotal-mesh", "cotal");
const codexInstalled = () => { try { return join(codexCache, readdirSync(codexCache)[0]); } catch { return codexCache; } };
const recorded = () => ({ server: json(join(plugin, ".mcp.json")).mcpServers?.cotal?.command, ...record(), user: json(join(homedir(), ".claude.json")).mcpServers?.cotal?.command, plugin: json(join(plugin, ".claude-plugin", "plugin.json")).version,
  hooks: [...new Set((existsSync(join(plugin, "hooks", "hooks.json")) ? readFileSync(join(plugin, "hooks", "hooks.json"), "utf8") : "").match(/[^"]+cotal-node\.exe|[^"]+\\node\.exe/g) ?? [])].length,
  codex: json(join(codexPlugin, ".mcp.json")).mcpServers?.cotal?.command, codexCached: json(join(codexInstalled(), ".mcp.json")).mcpServers?.cotal?.command });
/** The PATH a terminal opened now has: installing an agent app adds its folder to the user's PATH. */
async function newTerminal() {
  const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"], 60_000);
  const key = Object.keys(env).find(name => name.toLowerCase() === "path"); env[key] = `${stdout.trim()};${env[key]}`;
  for (const name of ["claude", "codex"]) say(`${name} in a new terminal`, (await run("where.exe", [name], 60_000)).stdout.trim().split(/\r?\n/)[0] || "not found");
}
/** One MCP server's side of the conversation. */
function speak(child) {
  const waiting = new Map(); let seq = 0, buffer = "";
  child.stdout.setEncoding("utf8").on("data", text => { buffer += text; for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); try { const message = JSON.parse(line); waiting.get(message.id)?.(message); } catch { /* not a reply */ } } });
  const ask = (method, params) => new Promise(resolve => { const id = ++seq; const timer = setTimeout(() => resolve({ timeout: true }), 60_000); waiting.set(id, message => { clearTimeout(timer); resolve(message); }); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  return { tools: async () => { const list = await ask("tools/list", {}); return list.result?.tools?.length ?? list; },
    hello: async () => { const answer = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } }); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`); return Boolean(answer.result); } };
}
const copies = () => { try { return readdirSync(join(root, "daemon", "mr", "chat-node")); } catch (error) { return error.code; } };
const isCopy = path => typeof path === "string" && path.toLowerCase().startsWith(`${root}\\daemon\\mr\\chat-node\\`.toLowerCase());
/** What one open chat keeps running, each started as the plugin starts it. */
async function openChat(name) {
  const server = json(join(plugin, ".mcp.json")).mcpServers.cotal, { argv, node: own } = record(), session = "3f0c5a52-8a53-4a07-9b0e-6d3d1f6f0a11", helper = own ?? argv[0];
  const options = { env: { ...env, CLAUDE_PLUGIN_ROOT: plugin }, windowsHide: true };
  const mcp = spawn(server.command, server.args.map(arg => arg.replace("${CLAUDE_PLUGIN_ROOT}", plugin)), { ...options, stdio: ["pipe", "pipe", "ignore"] });
  const reader = spawn(helper, [join(plugin, "dist", "monitor.cjs"), "--native", "--session", session], { ...options, stdio: "ignore" });
  const hold = spawn(helper, [join(plugin, "dist", "monitor.cjs"), "--hold", session], { ...options, stdio: "ignore" });
  // Codex starts its server inside the plugin it installed.
  const home = codexInstalled(), own2 = json(join(home, ".mcp.json")).mcpServers.cotal;
  const codex = spawn(own2.command, own2.args, { cwd: home, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const claudeSide = speak(mcp), codexSide = speak(codex), hello = [await claudeSide.hello(), await codexSide.hello()];
  await delay(3000);
  const all = { server: mcp, reader, hold, codex };
  const running = () => Object.values(all).every(child => child.exitCode === null && child.signalCode === null);
  const answers = async () => { const counts = [await claudeSide.tools(), await codexSide.tools()]; return counts.every(count => Number(count) > 0) ? counts[0] : 0; };
  check(`${name}: the Claude chat's server, reader and hold and the Codex chat's server run and both servers answer`, running() && hello.every(Boolean) && Number(await answers()) > 0, { hello, exits: Object.fromEntries(Object.entries(all).map(([key, child]) => [key, child.exitCode])) });
  return { running, answers, exits: () => Object.fromEntries(Object.entries(all).map(([key, child]) => [key, child.exitCode ?? child.signalCode])),
    close: async () => { mcp.stdin.end(); codex.stdin.end(); await delay(2000); for (const child of Object.values(all)) child.kill(); await delay(1000); } };
}
const stays = async (name, chat) => { const running = chat.running(), tools = running ? await chat.answers() : 0; check(name, running && Number(tools) > 0, { exits: chat.exits(), tools }); };
const drained = async () => { for (const end = Date.now() + 120_000; Date.now() < end; await delay(50)) try { if (readFileSync(join(setupHome, "helper.log"), "utf8").includes('"mode":"drain","code":0')) return true; } catch { /* no log yet */ } return false; };
// The updater keeps its log at 200 lines, so each case starts with an empty one.
const mark = () => rmSync(join(setupHome, "helper.log"), { force: true });

// 1. A chat set up by the released version.
await setup(`install ${released}`, released);
say("service install", (await bridge({ op: "install" })).ok ?? "no result");
say("service answers", await serviceAt(released));
say("connectors", { exit: (await run(node, [cli, "ext", "seed"], 900_000)).code });
for (const name of ["claude", "codex"]) { const app = await bridge({ op: "agent-app-install", name }); say(`${name} installed by the app`, app.ok === true ? "ok" : app); }
for (const name of ["claude", "codex"]) { const set = await bridge({ op: "agent-app-setup", name }); say(`${name} chats set up`, set.ok === true ? "ok" : set); }
await newTerminal();
say(`recorded by ${released}`, recorded());
let chat = await openChat(`${released}`);
const blocked = await setup(`${first} with a chat set up by ${released}`, first, ["/P", "/UPDATE"]);
check(`the known limit: a chat set up by ${released} still stops this one update`, blocked.code === 21 && blocked.installed === released, blocked);
await chat.close();
const moved = await setup(`${first} with that chat closed`, first, ["/P", "/UPDATE"]);
check(`${first} installs once the chat is closed`, moved.installed === first && moved.code === 0, moved);
check("the service answers", await serviceAt(first));

// 2. Any command on the new version moves the chats to the private copy.
const seed = await run(node, [cli, "ext", "seed"], 900_000);
say("connector refresh", { exit: seed.code, tail: seed.stderr.slice(-600) });
say(`recorded by ${first}`, recorded()); say("copies", copies());
const own = recorded();
check("Claude's server, record, user entry and hooks name the private copy", isCopy(own.server) && own.node === own.server && own.user === own.server && own.hooks === 1, own);
check("Codex's server names the same copy, also in what Codex installed", isCopy(own.codex) && own.codex === own.server && own.codexCached === own.server, [own.codex, own.codexCached]);
check("the record still runs the installed CLI", own.argv?.[0]?.toLowerCase() === node.toLowerCase(), own.argv);
check("the copy is the app's Node", hash(own.server) === hash(node));

// 3. The next update, with everything the chat keeps running open.
chat = await openChat(first);
const again = await bridge({ op: "agent-app-setup", name: "claude" });
check("setting up again beside the open chat succeeds and changes nothing", again.ok === true && JSON.stringify(recorded()) === JSON.stringify(own), again.ok === true ? recorded() : again);
await stays("the chat keeps running through that", chat);
const update = await setup(`${next} with the chat open`, next, ["/P", "/UPDATE"]);
check(`${next} installs with the chat open`, update.installed === next && update.code === 0, update);
await stays("the chat keeps running through the update", chat);
check("the service answers after it", await serviceAt(next));
const later = await openChat(`${next}, before any refresh`);
await later.close();
const reseed = await run(node, [cli, "ext", "seed"], 900_000);
say("the refresh with the chat open", { exit: reseed.code, tail: (reseed.stdout + reseed.stderr).slice(-1500) });
check("the refresh with the chat open succeeds", reseed.code === 0);
const after = recorded();
say(`recorded by ${next}`, { exit: reseed.code, ...after });
check("the refresh keeps the chats on a private copy", isCopy(after.server) && after.node === after.server && hash(after.server) === hash(node) && after.codex === after.server && after.codexCached === after.server, after);
const second = await run(node, [cli, "update"], 900_000);
say("a second refresh", { exit: second.code, tail: (second.stdout + second.stderr).slice(-400) });
check("a second refresh changes nothing", JSON.stringify(recorded()) === JSON.stringify(after), recorded());
await stays("the chat keeps running through the refreshes", chat);

// 4. An update that is refused, and one that stops partway, with the chat open.
const unrelated = spawn(node, ["-e", "setInterval(() => {}, 1000)"], { env, windowsHide: true, stdio: "ignore" });
await delay(1000);
const refused = await setup("an update beside an unrelated program on the app's own Node", next, ["/P", "/UPDATE"]);
check("it names only that program and replaces nothing", refused.code === 21 && refused.message?.includes(`(${unrelated.pid})`) && (refused.message.match(/\(\d+\)/g) ?? []).length === 1, refused);
unrelated.kill();
await stays("the chat keeps running through the refusal", chat);
check("the service answers after the refusal", await serviceAt(next));
mark();
let holder;
const holding = drained().then(ready => { if (ready) holder = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `$f=[IO.File]::Open('${join(root, "runtime", "package.json")}','Open','Read','None'); Start-Sleep -Seconds 600`], { env, windowsHide: true, stdio: "ignore" }); return ready; });
const partway = await setup("an update stopped partway by a held file", next, ["/P", "/UPDATE"]);
say("the file was held during the copy", await holding);
holder?.kill(); await delay(1000);
check("it stops partway", partway.code === 25, partway);
await stays("the chat keeps running through the stop", chat);
mark();
// Commands started while files are replaced: each runs one version or fails, and none is run again by itself.
const outcomes = []; let copying = true;
const commands = drained().then(async ready => { say("commands start after the drain", ready); while (copying) { const at = Date.now(), { code, stdout, stderr } = await run(node, [cli, "daemon", "status", "--json"], 60_000); let version; try { version = JSON.parse(stdout).cliVersion ?? JSON.parse(stdout).result?.version ?? "no version"; } catch { version = undefined; } outcomes.push({ ms: Date.now() - at, code, version, ...(code === 0 ? {} : { said: (stderr || stdout).trim().split("\n")[0]?.slice(0, 200) }) }); await delay(300); } });
const finished = await setup("the run that finishes it, with commands during the copy", next, ["/P", "/UPDATE"]);
copying = false; await commands;
say("commands during the copy", outcomes);
if (finished.code !== 0) say("the run without commands", await setup("the same without commands", next, ["/P", "/UPDATE"]));
check("the update is finished", installed() === next && json(join(setupHome, "result.json")).code === 0, json(join(setupHome, "result.json")));
await stays("the chat keeps running to the end", chat);
check("the service answers at the end", await serviceAt(next));
check("no unfinished copy is left", Array.isArray(copies()) && copies().every(name => /^[a-f0-9]{24}$/.test(name)), copies());
await chat.close();
console.log(bad.length ? `${bad.length} FAILED: ${bad.join("; ")}` : "all checks passed");
process.exit(bad.length ? 1 : 0);
