// An agent of a real Manager on a computer that has only Claude's desktop app, then also an installed command. Claude Code is the real
// one and the app's folder is laid out by hand: no desktop app runs here. Only the model is a stand-in.
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const windows = process.platform === "win32";
const root = realpathSync.native(mkdtempSync(join(windows ? homedir() : "/tmp", "sl-")));
const home = join(root, "h"), work = join(root, "w");
for (const d of [home, work, join(home, "AppData", "Local"), join(home, "AppData", "Roaming"), join(root, "t")]) mkdirSync(d, { recursive: true, mode: 0o700 });
const seen = [];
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
    if (body.stream) { res.writeHead(200, { "content-type": "text/event-stream" }); for (const e of events("hello from the stand-in")) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); }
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

// Three places Claude Code can be in: the app's own folder, a standalone install and an npm install. All hold the same program.
const exe = windows ? "claude.exe" : "claude", real = realpathSync.native(process.argv[2]), npm = realpathSync.native(process.argv[3]);
const store = windows ? join(env.LOCALAPPDATA, "Claude-Data", "claude_pzs8sxrjxfjjc", "claude-code") : join(env.XDG_CONFIG_HOME, "Claude", "claude-code");
const alone = join(home, ".local", "bin"); mkdirSync(alone, { recursive: true, mode: 0o700 });
const put = (file) => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); copyFileSync(real, file); chmodSync(file, 0o755); };
const copy = (version, name, complete = true) => { put(join(store, version, name, exe)); if (complete) writeFileSync(join(store, version, name, ".verified"), ""); };
const path = env.PATH ?? env.Path; for (const k of Object.keys(env)) if (/^path$/i.test(k)) delete env[k];
const setPath = (...first) => { env.PATH = [...first, path].join(delimiter); };
setPath(alone);

/** The Claude Code programs that run now, by path. Nothing else about a process is read or shown. */
const running = () => {
  const found = windows
    ? execFileSync("powershell", ["-NoProfile", "-Command", "Get-Process claude -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }; exit 0"], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean)
    : readdirSync("/proc").filter((p) => /^\d+$/.test(p)).flatMap((p) => { try { return [realpathSync(`/proc/${p}/exe`)]; } catch { return []; } });
  const below = (file, folder) => { const f = windows ? file.toLowerCase() : file, d = windows ? folder.toLowerCase() : folder; return f.startsWith(d); };
  return found.flatMap((file) => below(file, store) ? [`app ${file.slice(store.length + 1).split(/[\\/]/)[0]}`] : below(file, alone) ? ["standalone"] : below(file, npm) ? ["npm"] : /claude/i.test(file) ? [`elsewhere: ${file}`] : []);
};
let bad = 0;
const say = (ok, what, more = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "BAD "} ${what}${more ? ` | ${String(more).replace(/\s+/g, " ").slice(0, 1200)}` : ""}`); };
const until = async (test, ms) => { const end = Date.now() + ms; for (;;) { const hit = await test(); if (hit) return hit; if (Date.now() > end) return undefined; await new Promise((r) => setTimeout(r, 250)); } };
const says = (r) => (r.out + r.err).replace(/\s+/g, " ");
const structured = windows ? [] : ["--opt", "seat-mode=structured"];
/** Starts one agent, waits until its first message reached the model, and says which Claude Code ran it. */
const start = async (name) => {
  const mark = `${name.toUpperCase()}-MARK`;
  const r = await cotal(["spawn", "--space", "probe", "-H", "claude", "-d", "--name", name, "--json", ...structured, "--opt", "permission-mode=default", "--prompt", mark]);
  const answered = r.code === 0 && !!(await until(() => seen.find((s) => s.text.includes(mark)), 60_000));
  const ran = [...new Set(running())].join();
  return { code: r.code, answered, ran, said: says(r), ms: r.ms };
};
const stop = async (name) => { const r = await cotal(["stop", name, "--space", "probe"]); const gone = await until(() => running().length === 0, 20_000); say(r.code === 0 && gone, `${name} stops`, r.code === 0 ? "" : says(r)); };
const ran = (r, what, want) => say(r.answered && r.ran === want, `${what} (${r.ms} ms)`, r.answered && r.ran === want ? r.ran : JSON.stringify(r));
const row = async () => { const r = await cotal(["status", "--json"]); try { const s = JSON.parse(r.out); return (s.machine ?? s.result?.machine).connectors.find((c) => c.name === "claude"); } catch { return { unread: says(r).slice(-500) }; } };

console.log(`info claude in the environment before: ${running().length} running; on PATH: ${path.split(delimiter).filter((d) => ["claude", "claude.exe", "claude.cmd"].some((f) => existsSync(join(d, f)))).length}`);
copy("2.1.359", "ba9876543210", false);
const seed = await cotal(["ext", "seed"], 400_000);
say(seed.code === 0, `the connectors are set up (${seed.ms} ms)`, seed.code === 0 ? "" : says(seed));
const none = await row();
say(none && !none.desktopApp, "a download that isn't complete doesn't count", JSON.stringify(none));
copy("2.1.358", "0123456789ab");
const shown = await row();
say(shown?.desktopApp === "Claude", "cotal status says that Claude Code comes from the Claude app", JSON.stringify(shown));
const setup = await cotal(["setup", "--destination", "local", "--harness", "claude", "--project", work, "--space", "probe", "--no-input"], 400_000);
console.log(`info cotal setup with only the app: exit ${setup.code} | ${says(setup).slice(0, 900)}`);
const up = async (what) => { const r = await cotal(["up", "--root", work, "--space", "probe", "--detach"], 400_000); say(r.code === 0, `${what} (${r.ms} ms)`, r.code === 0 ? "" : says(r)); };
await up("the space starts with a Manager");
try {
  ran(await start("first"), "with only the app, an agent runs the app's Claude Code", "app 2.1.358");
  if (!windows) {
    const pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => { try { return realpathSync(`/proc/${p}/exe`).startsWith(store); } catch { return false; } });
    const has = pids.map((p) => (readFileSync(`/proc/${p}/environ`, "utf8").split("\0").find((v) => v.startsWith("PATH=")) ?? "").includes("claude-code"));
    say(pids.length > 0 && !has.includes(true), "the agent's PATH doesn't have the app's folder", `${pids.length} processes`);
  }
  await stop("first");
  // The app updates: it brings a new copy and takes the old one away.
  copy("2.1.360", "ccc876543210"); rmSync(join(store, "2.1.358"), { recursive: true });
  ran(await start("second"), "after an update of the app, the same Manager starts the new copy", "app 2.1.360");
  await stop("second");
  put(join(alone, exe));
  ran(await start("third"), "a standalone install that came later wins at the next start", "standalone");
  await stop("third");
  rmSync(join(alone, exe));
  const gone = await start("fourth");
  say(gone.code !== 0 && running().length === 0, "when that install goes away, the app's copy is not taken for it", gone.said);
  const downed = await cotal(["down", "--space", "probe", "--with-agents", "--yes"]);
  say(downed.code === 0, "the space stops", downed.code === 0 ? "" : says(downed));
  put(join(alone, exe)); setPath(windows ? npm : join(npm, "bin"), alone);
  await up("it starts again, with an npm install first on the PATH and a standalone one after it");
  ran(await start("fifth"), "the npm install wins over the later one and over the app", "npm");
  await stop("fifth");
} finally {
  const down = await cotal(["down", "--space", "probe", "--with-agents", "--yes"]);
  console.log(`info down: exit ${down.code}`, down.code === 0 ? "" : says(down).slice(-600));
  if (bad) for (const f of readdirSync(work, { recursive: true }).filter((f) => /\.log$/.test(String(f)))) { console.log(`--- ${f}`); console.log(readFileSync(join(work, String(f)), "utf8").slice(-6000)); }
  server.close();
}
console.log(bad ? `${bad} BAD` : "all ok");
process.exit(bad ? 1 : 0);
