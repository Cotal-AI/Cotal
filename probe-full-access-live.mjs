// Full access with the real Claude Code and the real command line: a person, an agent that starts another one with
// its own tool, the yes in a real terminal, a folder's rules, a company policy and Never. Only the model is a stand-in.
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const windows = process.platform === "win32";
const root = realpathSync.native(mkdtempSync(join(windows ? homedir() : "/tmp", "sl-")));
const home = join(root, "h"), work = join(root, "w"), brings = join(root, "b");
for (const d of [home, work, brings, join(home, "AppData", "Local"), join(home, "AppData", "Roaming"), join(root, "t")]) mkdirSync(d, { recursive: true, mode: 0o700 });
const seen = [], plays = new Map();
const callsTool = (name, input) => [
  { type: "message_start", message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${randomUUID().replaceAll("-", "")}`, name, input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
];
/** The agent that starts the helper has the helper's first message in its own history as well. */
const reached = (text, mark) => text.includes(mark) && !(mark === "HELPER-MARK" && text.includes("SPAWN-MARK"));
/** The tool the model asks for once a message with this mark reaches it. */
const play = (tools, text) => {
  for (const [mark, asked] of plays) {
    if (!reached(text, mark)) continue;
    const { tool, input } = asked;
    if (tools.some((t) => t.name === tool)) { plays.delete(mark); return callsTool(tool, input); }
    // Claude Code lists some tools by name only until the model looks them up.
    if (!asked.looked && tools.some((t) => t.name === "ToolSearch")) { asked.looked = true; return callsTool("ToolSearch", { query: `select:${tool}`, max_results: 3 }); }
    console.log(`info ${mark}: ${tool} is not among ${tools.map((t) => t.name).join(", ")}`);
  }
};
const events = (text) => [
  { type: "message_start", message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
];
const server = createServer((req, res) => {
  let text = ""; req.on("data", (c) => text += c); req.on("end", () => {
    if (!req.url.startsWith("/v1/messages")) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
    if (req.url.includes("count_tokens")) { res.writeHead(200, { "content-type": "application/json" }); res.end('{"input_tokens":5}'); return; }
    let body = {}; try { body = JSON.parse(text); } catch {}
    if (Array.isArray(body.tools) && body.tools.length) seen.push({ at: Date.now(), text });
    if (body.stream) { res.writeHead(200, { "content-type": "text/event-stream" }); for (const e of play(body.tools ?? [], text) ?? events("hello from the stand-in")) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); }
    else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 5 } })); }
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const env = {};
for (const [k, v] of Object.entries(process.env)) if (!/^(?:COTAL_|CLAUDE|ANTHROPIC_|GITHUB_|ACTIONS_|CI$)/.test(k)) env[k] = v;
Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"),
  TMPDIR: join(root, "t"), TEMP: join(root, "t"), TMP: join(root, "t"), DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1", ANTHROPIC_AUTH_TOKEN: "stand-in", ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
// The Manager starts with a filtered environment, so the stand-in is named where Claude itself reads it: the person's own settings.
mkdirSync(join(home, ".claude"), { mode: 0o700 });
writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: Object.fromEntries(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"].map((k) => [k, env[k]])) }), { mode: 0o600 });
const entry = join(process.cwd(), "bin", "dist", "cotal.js");
const cotal = (args, ms = 240_000) => new Promise((done) => {
  const from = Date.now(), child = spawn(process.execPath, [entry, ...args], { cwd: work, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = ""; child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d);
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  let ended; const finish = () => { if (ended) return; ended = true; clearTimeout(timer); done({ code: child.exitCode, out, err, ms: Date.now() - from }); };
  child.once("close", finish); child.once("exit", () => setTimeout(finish, 3000)); child.once("error", (e) => { err += e; finish(); });
});
const claudes = () => {
  if (windows) return execFileSync("tasklist", ["/FI", "IMAGENAME eq claude.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" }).split("\n").filter((l) => /claude\.exe/i.test(l)).length;
  return readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => { try { return /claude/.test(realpathSync(`/proc/${p}/exe`)); } catch { return false; } }).length;
};
let bad = 0;
const say = (ok, what, more = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "BAD "} ${what}${more ? ` | ${String(more).replace(/\s+/g, " ").slice(0, 900)}` : ""}`); };
const until = async (test, ms) => { const end = Date.now() + ms; for (;;) { const hit = await test(); if (hit) return hit; if (Date.now() > end) return undefined; await new Promise((r) => setTimeout(r, 250)); } };
const got = (mark, ms = 60_000) => until(() => seen.find((s) => reached(s.text, mark)), ms);
const structured = windows ? [] : ["--opt", "seat-mode=structured"];
const launch = (name, ...more) => cotal(["spawn", "--space", "probe", "-H", "claude", "-d", "--name", name, "--json", ...structured, ...more]);

console.log(`claude ${spawnSync("claude", ["--version"], { env, shell: true, encoding: "utf8" }).stdout.trim()}`);
const FULL = ["--opt", "permission-mode=bypassPermissions"], proof = (name) => join(root, "p", `${name}.txt`);
mkdirSync(join(root, "p"), { mode: 0o700 });
/** The agent is told to write a file outside its project, which Claude Code asks about in every other mode. */
const writes = (mark, name) => plays.set(mark, { tool: "Write", input: { file_path: proof(name), content: name } });
const says = (r) => (r.out + r.err).replace(/\s+/g, " ");
const nobody = /Nobody has allowed Full access for Claude Code on this computer yet/;
const setup = await cotal(["setup", "--destination", "local", "--harness", "claude", "--project", work, "--space", "probe", "--no-input"], 400_000);
say(setup.code === 0, `setup (${setup.ms} ms)`, setup.code === 0 ? "" : setup.out + setup.err);
mkdirSync(join(work, ".cotal", "agents"), { recursive: true });
writeFileSync(join(work, ".cotal", "agents", "lead.md"), "---\nname: lead\nagent: claude\ncapabilities: [spawn]\n---\nYou lead.\n");
const up = await cotal(["up", "--root", work, "--space", "probe", "--detach"], 400_000);
say(up.code === 0, `up (${up.ms} ms)`, up.code === 0 ? "" : up.out + up.err);
try {
  const before = claudes();
  const shown = await cotal(["host", "full-access", "--json"]);
  say(shown.code === 0 && /"undecided"/.test(shown.out), "nobody decided on this computer yet", says(shown).slice(0, 200));
  const person = await launch("full", ...FULL, "--prompt", "PERSON-MARK");
  say(person.code !== 0 && nobody.test(says(person)) && claudes() === before && !seen.some((s) => s.text.includes("PERSON-MARK")), `a person's start is refused with what to run, and nothing starts (${person.ms} ms)`, says(person));

  const lead = await cotal(["spawn", "lead", "--space", "probe", "-H", "claude", "-d", "--json", ...structured, "--opt", "permission-mode=default", "--prompt", "HELLO-MARK"]);
  say(lead.code === 0 && await got("HELLO-MARK"), `an agent that asks starts (${lead.ms} ms)`, lead.code === 0 ? "" : says(lead));
  writes("ASK-MARK", "asked");
  const asking = await launch("asks", "--opt", "permission-mode=default", "--prompt", "ASK-MARK");
  await got("ASK-MARK"); await new Promise((r) => setTimeout(r, 6000));
  say(asking.code === 0 && !plays.has("ASK-MARK") && !existsSync(proof("asked")), "control: an agent that asks doesn't write outside its project by itself", asking.code === 0 ? "" : says(asking));
  await cotal(["stop", "asks", "--space", "probe"]);

  writes("HELPER-MARK", "helper");
  plays.set("SPAWN-MARK", { tool: "mcp__cotal__cotal_spawn", input: { name: "helper", agent: "claude", persona: { prompt: "You help." }, prompt: "HELPER-MARK", launchOptions: { "seat-mode": "structured", "permission-mode": "bypassPermissions" } } });
  const sent = await cotal(["send", "--space", "probe", "--to", "lead", "SPAWN-MARK please"]);
  await got("SPAWN-MARK");
  const answer = await until(() => seen.find((s) => s.text.includes("SPAWN-MARK") && /"tool_result"/.test(s.text)), 60_000);
  say(sent.code === 0 && await got("HELPER-MARK", 90_000), "that agent starts another one with Full access, with its own tool and without anybody asked", !seen.some((s) => s.text.includes("SPAWN-MARK")) ? `the message never reached the model: ${says(sent)}` : answer ? JSON.stringify(JSON.parse(answer.text).messages.at(-1)).slice(0, 700) : `no answer to the tool: ${says(sent)}`);
  say(await until(() => existsSync(proof("helper")), 30_000), "which writes outside its project without asking");
  const twice = await launch("full", ...FULL, "--prompt", "PERSON-MARK");
  say(twice.code !== 0 && nobody.test(says(twice)), "that gives a person nothing", says(twice));

  const typed = async (word, keys) => {
    const { spawn: openPty } = createRequire(join(process.cwd(), "bin", "package.json"))("@lydell/node-pty");
    const term = openPty(process.execPath, [entry, "host", "full-access", word], { cwd: work, env, cols: 110, rows: 60 });
    let screen = "", over; term.onData((d) => { screen += d; }); term.onExit((e) => { over = e.exitCode; });
    const plain = () => screen.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>]*[ -/]*[@-~]/g, "").replace(/[│|◆◇]/g, " ").replace(/\s+/g, " ");
    const asked = await until(() => /type y to confirm/.test(plain()), 60_000);
    if (asked) { await new Promise((r) => setTimeout(r, 300)); term.write(keys); }
    await until(() => over !== undefined, 20_000);
    return { asked, over, text: plain() };
  };
  const script = await cotal(["host", "full-access", "allow"]);
  say(script.code !== 0 && /asks a person/.test(says(script)), "a script can't allow it", says(script));
  const yes = await typed("allow", "y\r");
  say(yes.asked && yes.over === 0 && /Bypass Permissions mode/.test(yes.text), "a person allows it in a terminal after the whole warning", yes.asked && yes.over === 0 ? "" : yes.text);
  writes("ALLOWED-MARK", "allowed");
  const allowed = await launch("allowed", ...FULL, "--prompt", "ALLOWED-MARK");
  say(allowed.code === 0 && await got("ALLOWED-MARK"), `then a person's agent starts with Full access (${allowed.ms} ms)`, allowed.code === 0 ? "" : says(allowed));
  say(await until(() => existsSync(proof("allowed")), 30_000), "and writes outside its project without asking");

  mkdirSync(join(brings, ".claude")); writeFileSync(join(brings, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm *)"] } }));
  const limited = await launch("limited", ...FULL, "--cwd", brings, "--prompt", "LIMITED-MARK");
  say(limited.code !== 0 && /limit what an agent may do/.test(says(limited)) && !seen.some((s) => s.text.includes("LIMITED-MARK")), "a new folder with rules of its own is refused Full access", says(limited));
  // In the home folder, the folder's .claude is the person's own. Every start has its settings.json. Its settings.local.json is
  // another matter: Claude Code reads that one for this folder only, so a start without the folder's settings leaves it out.
  const own = join(home, ".claude", "settings.json"), local = join(home, ".claude", "settings.local.json"), kept = readFileSync(own, "utf8");
  const direct = (mark, name, ...more) => {
    writes(mark, name);
    const child = spawn("claude", ["-p", mark, "--permission-mode", "bypassPermissions", ...more], { cwd: home, env, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let text = ""; for (const pipe of [child.stdout, child.stderr]) pipe.on("data", (d) => text += d);
    return new Promise((done) => { const timer = setTimeout(() => child.kill("SIGKILL"), 90_000); child.once("close", (code) => { clearTimeout(timer); plays.delete(mark); done({ code, text, wrote: existsSync(proof(name)) }); }); });
  };
  writeFileSync(own, JSON.stringify({ ...JSON.parse(kept), permissions: { deny: ["Bash(rm *)"] } }));
  writes("HOME-MARK", "home");
  const athome = await launch("athome", ...FULL, "--cwd", home, "--prompt", "HOME-MARK");
  say(athome.code === 0 && await until(() => existsSync(proof("home")), 60_000), "a person's own rules don't stop a start in their home folder", athome.code === 0 ? "" : says(athome));
  await cotal(["stop", "athome", "--space", "probe"]);
  writeFileSync(local, JSON.stringify({ permissions: { deny: ["Write"] } }));
  const whole = await direct("WHOLE-MARK", "whole"), userOnly = await direct("USER-MARK", "useronly", "--setting-sources", "user");
  say(whole.code === 0 && !whole.wrote && userOnly.code === 0 && userOnly.wrote, "Claude Code follows a deny rule in ~/.claude/settings.local.json, and not with the person's settings alone", JSON.stringify({ whole, userOnly }));
  const besides = await launch("besides", ...FULL, "--cwd", home, "--prompt", "BESIDES-MARK");
  say(besides.code !== 0 && /limit what an agent may do/.test(says(besides)) && !seen.some((s) => s.text.includes("BESIDES-MARK")), "so a start there with such a rule is refused", says(besides));
  rmSync(local); writeFileSync(own, kept);
  for (const name of ["allowed", "helper"]) { const stop = await cotal(["stop", name, "--space", "probe"]); say(stop.code === 0, `${name} stops (${stop.ms} ms)`, stop.code === 0 ? "" : says(stop)); }

  const policy = windows ? "C:\\Program Files\\ClaudeCode" : "/etc/claude-code", text = JSON.stringify({ permissions: { disableBypassPermissionsMode: "disable" } });
  if (windows) { mkdirSync(policy, { recursive: true }); writeFileSync(join(policy, "managed-settings.json"), text); }
  else execFileSync("sudo", ["sh", "-c", `mkdir -p ${policy} && cat > ${policy}/managed-settings.json && chmod -R a+rX ${policy}`], { input: text });
  const ruled = await launch("ruled", ...FULL, "--prompt", "RULED-MARK");
  say(ruled.code !== 0 && !seen.some((x) => x.text.includes("RULED-MARK")), "a company policy that turns Full access off is refused before any work", says(ruled));

  const never = await cotal(["host", "full-access", "never"]);
  const after = await launch("after", ...FULL, "--prompt", "NEVER-MARK");
  say(never.code === 0 && after.code !== 0 && /set to Never/.test(says(after)), "after Never nothing starts with it", says(after));
  const stop = await cotal(["stop", "lead", "--space", "probe"]);
  say(stop.code === 0 && await until(() => claudes() <= before, 15_000), "and no Claude process is left at the end", says(stop));
} finally {
  const down = await cotal(["down", "--space", "probe", "--with-agents", "--yes"]);
  console.log(`info down: exit ${down.code}`, down.code === 0 ? "" : (down.out + down.err).slice(-600));
  for (const f of readdirSync(work, { recursive: true }).filter((f) => /\.log$/.test(String(f)))) { const log = readFileSync(join(work, String(f)), "utf8"); console.log(`--- ${f}`); console.log(bad ? log.slice(-6000) : log.split("\n").filter((l) => /Full access/.test(l)).join("\n")); }
  server.close();
}
console.log(bad ? `${bad} BAD` : "all ok");
process.exit(bad ? 1 : 0);
